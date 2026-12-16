// The Recurring list (src/recurring.ts): its tables, what is suggested for it and why, which section and
// whose each is, when it is next due, and what it all comes to. Made-up households in throwaway databases.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Db, openDb } from "../src/db.ts";
import { removePerson, setRecurringOverride, updateAccount, updatePerson } from "../src/ledger.ts";
import { perMonth, perYear, recurringItems, recurringList, recurringSuggestions, totalsOf } from "../src/recurring.ts";
import { addMonths, recurringModel } from "../src/spending.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";
import { renewals } from "./helpers/renewals.ts";
import { copyInto, everything, openAsOf, schema, version } from "./helpers/older.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-recurring-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14";
let n = 0;

const household = () => renewals(join(dir, `h${n++}.db`));

// ── The tables ───────────────────────────────────────────────────────────────

test("the two tables are added empty, to a new database and to an earlier one, and every row that was there is as it was", async () => {
  const fresh = openDb(join(dir, "fresh.db"));
  for (const from of [13, 14]) {
    const path = join(dir, `v${from}.db`);
    const before = (await openAsOf(from, dir))(path);
    assert.ok(!schema(before).some((t) => t.name.startsWith("recurring_items") || t.name === "recurring_nudges"));
    copyInto(before, seedDemo(after));
    // What somebody has said about a merchant is not read, moved or rewritten either.
    setRecurringOverride(before, "sample bistro", "subscription");
    const print = (db: Db, tables?: string[]) => Object.fromEntries(Object.entries(everything(db, tables)).map(([table, rows]) => [table, { rows: rows.length, hash: createHash("sha256").update(JSON.stringify(rows)).digest("hex") }]));
    const [was, wasSchema] = [print(before), schema(before)];
    assert.ok(was.transactions!.rows > 100 && was.recurring_overrides!.rows === 1);
    before.close();

    const now = openDb(path);
    assert.deepEqual([version(now), schema(now)], [version(fresh), schema(fresh)]);
    assert.deepEqual(print(now, Object.keys(was)), was);
    for (const thing of wasSchema) assert.deepEqual(schema(now).find((t) => t.name === thing.name), thing, thing.name);
    assert.deepEqual(everything(now, ["recurring_items", "recurring_nudges"]), { recurring_items: [], recurring_nudges: [] });
    now.close();
  }
  fresh.close();
});

test("the tables hold only what makes sense, and a merchant once for each account that pays it", () => {
  const { db, alex, sam, keep } = household();
  for (const [fields, why] of [
    [{ section: "adhoc" }, /CHECK/], [{ amount_cents: 0 }, /CHECK/], [{ amount_cents: -5 }, /CHECK/], [{ cadence: "daily" }, /CHECK/], [{ status: "gone" }, /CHECK/],
    [{ origin: "guess" }, /CHECK/], [{ owner_set: 2 }, /CHECK/], [{ name: null }, /NOT NULL/], [{ account_id: 999 }, /FOREIGN KEY/],
  ] as const) assert.throws(() => keep(fields), why, JSON.stringify(fields));
  const first = keep({ merchant: "samplecast", account_id: alex });
  keep({ merchant: "samplecast", account_id: sam });
  keep({ merchant: "samplecast" });
  assert.throws(() => keep({ merchant: "samplecast", account_id: alex }), /UNIQUE/);
  // With no account the index still knows the two for the same, and with no merchant they are not.
  assert.throws(() => keep({ merchant: "samplecast" }), /UNIQUE/);
  keep({});
  keep({});
  // One answer to a question about an item, and it goes with the item.
  const answer = () => db.prepare("INSERT INTO recurring_nudges (item_id, kind, decision) VALUES (?, 'unused', 'dismissed')").run(first);
  answer();
  assert.throws(answer, /UNIQUE/);
  db.prepare("DELETE FROM recurring_items WHERE id = ?").run(first);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recurring_nudges").get()!.n, 0);
  db.close();
});

// ── Suggestions ──────────────────────────────────────────────────────────────

test("in the demo everything Hearth takes to recur is suggested, in the section it is already in, and a charge seen twice", () => {
  const db = openDb(seedDemo(after));
  // Yearly renewals are not in the demo, so these are added: one that fits, and some that only look like it.
  const card = (db.prepare("SELECT id FROM accounts WHERE name = 'Sam Card'").get() as { id: number }).id;
  const add = (date: string, cents: number, name: string, category: string) => db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)").run(card, date, -cents, name, category, `${name}${date}`);
  add("2025-03-09", 11900, "Orchard Photo Storage", "Subscriptions");
  add("2026-03-11", 12900, "Orchard Photo Storage", "Subscriptions");
  add("2025-06-20", 64000, "Sampleview Home Insurance", "Insurance");
  add("2026-06-18", 66000, "Sampleview Home Insurance", "Insurance");

  const model = recurringModel(db, "2026-12", DEMO_TODAY);
  const all = recurringSuggestions(db, DEMO_TODAY);
  const of = (why: string) => all.filter((s) => s.why === why);
  assert.ok(model.recurring.size >= 14);
  assert.deepEqual(of("monthly").map((s) => s.merchant).sort(), [...model.recurring.keys()].sort());
  for (const s of of("monthly")) {
    const r = model.recurring.get(s.merchant)!;
    assert.deepEqual([s.section, s.amount_cents, s.cadence], [r.kind, r.expected, "monthly"], s.merchant);
  }
  assert.deepEqual(of("seen_twice").map((s) => [s.merchant, s.section, s.amount_cents, s.next_charge_on, s.seen]), [["demo game pass", "subscription", 1499, "2027-01-02", 2]]);
  assert.deepEqual(of("yearly").map((s) => [s.merchant, s.section, s.amount_cents, s.cadence, s.next_charge_on, s.account.name, s.owner, s.category, s.seen]), [
    ["orchard photo storage", "subscription", 12400, "yearly", "2027-03-11", "Sam Card", "Sam", "Subscriptions", 2],
    ["sampleview home insurance", "bill", 65000, "yearly", "2027-06-18", "Sam Card", "Sam", "Insurance", 2],
  ]);
  // Charged already this month: next month. Not yet: this month, on its usual day.
  const next = Object.fromEntries(all.map((s) => [s.merchant, s.next_charge_on]));
  assert.deepEqual([next["sample court apartments"], next["example video"]], ["2027-01-01", "2026-12-15"]);
  // Suggesting is only reading, and the split between bills and subscriptions has no yearly ones in it.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recurring_items").get()!.n, 0);
  assert.ok(!model.recurring.has("orchard photo storage"));
  db.close();
});

test("yearly: eleven to thirteen months apart, for about the same, at least twice, and not long gone", () => {
  const { charge, suggested, db, monthly } = household();
  const twice = (name: string, a: string, b: string, first = 100, second = 100) => { charge(a, first, name); charge(b, second, name); };
  twice("Fits", "2025-07-10", "2026-07-10");
  twice("Eleven Months", "2025-08-10", "2026-07-10");
  twice("Thirteen Months", "2025-06-10", "2026-07-10");
  twice("Too Soon", "2025-08-11", "2026-07-10");
  twice("Too Late", "2025-06-09", "2026-07-10");
  twice("Dearer By A Third", "2025-07-10", "2026-07-10", 100, 140);
  twice("Twice The Price", "2025-07-10", "2026-07-10", 100, 200);
  twice("Just Recent Enough", "2024-11-14", "2025-11-14");
  twice("Long Gone", "2024-11-13", "2025-11-13");
  charge("2026-07-10", 100, "Once Only");
  // Bought from all through the year: a year apart from one another is what some of its charges are bound to be.
  monthly(3, 40, "Pixelbox Shop", null, undefined, 14);
  charge("2026-10-19", 12, "Pixelbox Shop");
  // Three years running, and a stray charge from before they began.
  for (const date of ["2023-01-10", "2023-09-02", "2024-09-04", "2025-09-01", "2026-09-03"]) charge(date, 80, "Three Years Running");
  twice("Said To Be A One Off", "2025-07-10", "2026-07-10");
  setRecurringOverride(db, "said to be a one off", "adhoc");
  // Charged last month and said to be a bill: the model has it come every month, and the year between says otherwise.
  twice("Said To Be A Bill", "2025-10-20", "2026-10-20", 60, 60);
  setRecurringOverride(db, "said to be a bill", "bill");

  const yearly = Object.values(suggested()).filter((s) => s.why === "yearly");
  assert.deepEqual(yearly.map((s) => s.name).sort(), ["Dearer By A Third", "Eleven Months", "Fits", "Just Recent Enough", "Said To Be A Bill", "Thirteen Months", "Three Years Running"]);
  const by = suggested();
  assert.deepEqual([by["fits"]!.next_charge_on, by["three years running"]!.seen, by["three years running"]!.next_charge_on], ["2027-07-10", 4, "2027-09-03"]);
  assert.deepEqual([by["said to be a bill"]!.section, by["said to be a bill"]!.cadence], ["bill", "yearly"]);
  db.close();
});

test("the section follows how Hearth already tells the two apart, and what somebody has said of the merchant", () => {
  const { db, monthly, suggested } = household();
  monthly(3, 90, "Demo Mobile", "Phone");
  monthly(4, 149.99, "Just Under", "Shopping");
  monthly(5, 150, "At The Floor", "Shopping");
  monthly(6, 20, "Demotune Music", "Subscriptions");
  monthly(7, 20, "Called A Bill", "Subscriptions");
  monthly(8, 900, "Called A Subscription", "Housing");
  setRecurringOverride(db, "called a bill", "bill");
  setRecurringOverride(db, "called a subscription", "subscription");
  assert.deepEqual(Object.fromEntries(Object.values(suggested()).map((s) => [s.name, s.section])), {
    "Demo Mobile": "bill", "Just Under": "subscription", "At The Floor": "bill", "Demotune Music": "subscription", "Called A Bill": "bill", "Called A Subscription": "subscription",
  });
  db.close();
});

test("what has been confirmed or turned down is not suggested again, whatever has become of it", () => {
  const { db, monthly, keep, suggested } = household();
  for (const [i, name] of ["Active", "Paused", "Cancelled", "Dismissed", "By Name", "Left"].entries()) monthly(3 + i, 20, name);
  for (const status of ["active", "paused", "cancelled", "dismissed"]) keep({ merchant: status, name: status, status, origin: "detected" });
  // Added by hand, with no merchant on it yet: its name is what it goes by.
  keep({ name: "By name" });
  assert.deepEqual(Object.keys(suggested()), ["left"]);
  assert.ok(!recurringItems(db, TODAY).some((i) => i.name === "dismissed"));
  db.close();
});

test("a suggestion takes its account, owner and category from the latest charge", () => {
  const { db, monthly, charge, alex, sam, suggested } = household();
  monthly(5, 20, "Moved Cards", "Entertainment", alex, 4, 2);
  charge("2026-11-05", 22, "Moved Cards", "Subscriptions", sam);
  const s = suggested()["moved cards"]!;
  assert.deepEqual([s.account, s.owner, s.category, s.amount_cents], [{ id: sam, name: "Sam Card" }, "Sam", "Subscriptions", 2000]);
  // A person's view has what is theirs and what is joint.
  monthly(6, 20, "Alex Only", null, alex);
  monthly(7, 20, "Both Of Us");
  assert.deepEqual(Object.keys(suggested("Alex")).sort(), ["alex only", "both of us"]);
  assert.deepEqual(Object.keys(suggested("Sam")).sort(), ["both of us", "moved cards"]);
  assert.equal(Object.keys(suggested()).length, 3);
  db.close();
});

// ── Whose ────────────────────────────────────────────────────────────────────

test("an item belongs to whoever owns the account that pays it, until somebody says otherwise", () => {
  const { db, alex, sam, samId, joint, keep, items } = household();
  keep({ name: "Follows", account_id: alex });
  keep({ name: "Told", account_id: alex, owner: "Sam", owner_set: 1 });
  keep({ name: "Shared", account_id: joint });
  keep({ name: "Nobody's" });
  const owners = () => Object.fromEntries(items().map((i) => [i.name, i.owner]));
  assert.deepEqual(owners(), { Follows: "Alex", Told: "Sam", Shared: "joint", "Nobody's": null });
  const seen = (who: string) => items(TODAY, who).map((i) => i.name).sort();
  assert.deepEqual(seen("Alex"), ["Follows", "Nobody's", "Shared"]);
  assert.deepEqual(seen("Sam"), ["Nobody's", "Shared", "Told"]);

  // The account changes hands, and what follows it goes along.
  updateAccount(db, alex, { owner: "joint" });
  assert.deepEqual([owners().Follows, owners().Told], ["joint", "Sam"]);
  // A new name is carried over; and somebody who leaves leaves nothing behind in their name.
  updatePerson(db, samId, { name: "Samira", birthYear: null, relationship: "partner" });
  assert.equal(owners().Told, "Samira");
  updateAccount(db, sam, { owner: "joint" });
  removePerson(db, samId);
  assert.equal(owners().Told, "joint");
  db.close();
});

// ── When ─────────────────────────────────────────────────────────────────────

test("the next day it is due is counted on past each charge that comes, and a missed one is said to be missed after a week", () => {
  const { db, alex, joint, charge, keep, items } = household();
  keep({ name: "Samplecast", merchant: "samplecast", account_id: joint, next_charge_on: "2026-10-31" });
  const at = (today: string) => { const i = items(today)[0]!; return [i.next_charge_on, i.not_seen_since]; };
  assert.deepEqual(at("2026-10-20"), ["2026-10-31", null]);
  // A day or two early is the one that was due, and the 31st is the 31st again after a shorter month.
  charge("2026-10-29", 10, "Samplecast");
  assert.deepEqual(at("2026-11-01"), ["2026-11-30", null]);
  charge("2026-12-01", 10, "Samplecast");
  assert.deepEqual(at("2026-12-14"), ["2026-12-31", null]);
  // Nothing in January: a week's grace, and then it has not been seen.
  assert.deepEqual(at("2027-01-07"), ["2026-12-31", null]);
  assert.deepEqual(at("2027-01-08"), ["2026-12-31", "2026-12-31"]);
  assert.deepEqual(at("2027-02-03"), ["2027-01-31", "2026-12-31"]);
  // Somebody else's charge from the same merchant is not this one's.
  charge("2027-01-31", 10, "Samplecast", null, alex);
  assert.deepEqual(at("2027-02-03"), ["2027-01-31", "2026-12-31"]);
  charge("2027-02-02", 10, "Samplecast");
  assert.deepEqual(at("2027-02-03"), ["2027-02-28", null]);
  // A day given when that charge was already there is the next one, however soon after it.
  db.prepare("UPDATE recurring_items SET next_charge_on = '2027-02-10', charged_through = '2027-02-02'").run();
  assert.deepEqual(at("2027-02-03"), ["2027-02-10", null]);
  charge("2027-02-09", 10, "Samplecast");
  assert.deepEqual(at("2027-02-09"), ["2027-03-10", null]);
  db.prepare("UPDATE recurring_items SET next_charge_on = '2026-10-31', charged_through = NULL").run();
  // Nothing about the item itself was changed by any of that.
  assert.deepEqual({ ...db.prepare("SELECT status, next_charge_on, updated_at FROM recurring_items").get() }, { status: "active", next_charge_on: "2026-10-31", updated_at: null });
  db.close();
});

test("weekly and yearly items move on by the week and the year, only a monthly active one is said to be missed, and a day not given is taken from the last charge", () => {
  const { db, charge, keep, items } = household();
  charge("2026-12-08", 10, "Weekly Box");
  charge("2026-12-11", 120, "Yearly Pass");
  charge("2026-12-05", 9, "No Day Given");
  keep({ name: "Weekly Box", cadence: "weekly", next_charge_on: "2026-12-01" });
  keep({ name: "Yearly Pass", cadence: "yearly", next_charge_on: "2026-12-20" });
  keep({ name: "No Day Given" });
  keep({ name: "Nothing Known" });
  keep({ name: "Old Yearly", cadence: "yearly", next_charge_on: "2026-10-01" });
  keep({ name: "Paused", status: "paused", next_charge_on: "2026-10-01" });
  keep({ name: "Missed", next_charge_on: "2026-12-06" });
  assert.deepEqual(Object.fromEntries(items().map((i) => [i.name, [i.next_charge_on, i.not_seen_since]])), {
    "Old Yearly": ["2026-10-01", null], Paused: ["2026-12-01", null], Missed: ["2026-12-06", "2026-12-06"], "Weekly Box": ["2026-12-15", null],
    "No Day Given": ["2027-01-05", null], "Yearly Pass": ["2027-12-20", null], "Nothing Known": [null, null],
  });
  // Soonest first, and what has no day at the end.
  assert.deepEqual(items().map((i) => i.name), ["Old Yearly", "Paused", "Missed", "Weekly Box", "No Day Given", "Yearly Pass", "Nothing Known"]);
  db.close();
});

// ── What it comes to ─────────────────────────────────────────────────────────

test("a month and a year of each, in whole cents, and only what is active in the totals", () => {
  assert.deepEqual([perMonth(1599, "monthly"), perYear(1599, "monthly")], [1599, 19188]);
  assert.deepEqual([perMonth(13900, "yearly"), perYear(13900, "yearly")], [1158, 13900]); // 1158.33…
  assert.deepEqual([perMonth(1000, "weekly"), perYear(1000, "weekly")], [4333, 52000]); // 4333.33…
  assert.deepEqual([perMonth(6, "yearly"), perMonth(5, "yearly")], [1, 0]);
  const { db, keep } = household();
  keep({ name: "Rent", section: "bill", amount_cents: 285000 });
  keep({ name: "Home insurance", section: "bill", amount_cents: 64999, cadence: "yearly" });
  keep({ name: "Demotune", amount_cents: 1699 });
  keep({ name: "Veg box", amount_cents: 2345, cadence: "weekly" });
  keep({ name: "Photos", amount_cents: 12900, cadence: "yearly" });
  for (const status of ["paused", "cancelled", "dismissed"]) keep({ name: status, status, amount_cents: 99999 });
  const list = recurringList(db, TODAY);
  const sums = ({ monthly_cents, yearly_cents }: { monthly_cents: number; yearly_cents: number }) => [monthly_cents, yearly_cents];
  assert.deepEqual(sums(list.bill), [285000 + 5417, 285000 * 12 + 64999]);
  assert.deepEqual(sums(list.subscription), [1699 + 10162 + 1075, 1699 * 12 + 2345 * 52 + 12900]);
  assert.deepEqual(sums(list.totals), [list.bill.monthly_cents + list.subscription.monthly_cents, list.bill.yearly_cents + list.subscription.yearly_cents]);
  // The year is added up from the prices, and is not twelve of the rounded months.
  assert.notEqual(list.totals.yearly_cents, list.totals.monthly_cents * 12);
  for (const cents of [...sums(list.totals), ...list.bill.items.flatMap(sums)]) assert.ok(Number.isInteger(cents));
  // Paused and cancelled are still on the list, for the page to fold away; what was turned down is not.
  assert.deepEqual(list.subscription.items.map((i) => i.status).sort(), ["active", "active", "active", "cancelled", "paused"]);
  assert.deepEqual(totalsOf([]), { monthly_cents: 0, yearly_cents: 0 });
  db.close();
});

test("a long number in a description is not kept in a name", () => {
  const { db, monthly, suggested } = household();
  monthly(3, 20, "Samplecast Streaming ****4821 00991234");
  const [s] = Object.values(suggested());
  assert.doesNotMatch(JSON.stringify([s!.name, s!.merchant]), /\d{3}/);
  db.close();
});
