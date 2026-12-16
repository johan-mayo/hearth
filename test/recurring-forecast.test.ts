// Still to come, on Spending, and Coming up, on the Overview, once there is a Recurring list: what is on it goes by its
// saved price and day, what has been paused, cancelled or turned down is on neither, and the rest is as it was.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { monthOverview } from "../src/overview.ts";
import { changeRecurring } from "../src/recurring-actions.ts";
import { recurringList } from "../src/recurring.ts";
import type { Overview } from "../web/src/api.ts";
import { stillToCome } from "../web/src/spending-figures.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";
import { renewals } from "./helpers/renewals.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-forecast-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14"; // the three weeks from here end on January 4
let n = 0;

function household() {
  const h = renewals(join(dir, `h${n++}.db`));
  const act = (action: string, fields: Record<string, unknown> = {}, day = TODAY) => changeRecurring(h.db, { action, ...fields }, day);
  const month = (day = TODAY, who?: string) => monthOverview(h.db, day.slice(0, 7), day, who) as unknown as Overview;
  /** What each of the two tiles lists: a name, a day, an amount, and whether it is late. */
  const coming = (day = TODAY, who?: string) => month(day, who).home.upcoming!.items.map((i) => [i.name, i.expected_on, i.amount_cents, ...(i.state === "expected_not_seen" ? ["late"] : [])]);
  const still = (day = TODAY, who?: string) => {
    const d = month(day, who), tile = stillToCome(d)!;
    assert.equal(tile.this_month_cents, d.spending.scheduled_cents, "the tile and the headline figure agree");
    return tile.items.map((i) => [i.name, i.expected_on, i.amount_cents, ...(i.late ? ["late"] : [])]);
  };
  return { ...h, act, month, coming, still };
}

test("a saved item is expected for its saved price on its saved day, and one nobody has answered about as before", () => {
  const h = household();
  h.monthly(20, 12, "Samplecast", "Streaming");
  h.monthly(22, 80, "Example Phone", "Phone");
  const before = h.still();
  assert.deepEqual(before, [["Samplecast", "2026-12-20", 1200], ["Example Phone", "2026-12-22", 8000]]);
  const { id } = h.act("confirm", { merchant: "samplecast" });
  // Confirmed as it was suggested, nothing moves.
  assert.deepEqual([h.still(), h.coming()], [before, before]);
  h.act("edit", { id, name: "Samplecast for two", amount_cents: 1599, next_charge_on: "2026-12-28" });
  const after = [["Example Phone", "2026-12-22", 8000], ["Samplecast for two", "2026-12-28", 1599]];
  assert.deepEqual([h.still(), h.coming()], [after, after]);
  // Moved to the other section it is still one charge, on both.
  h.act("move", { id, section: "bill" });
  assert.deepEqual([h.still(), h.coming()], [after, after]);
  const { spending } = h.month();
  assert.deepEqual([spending.scheduled_cents, spending.bills_monthly_cents, spending.subscriptions_monthly_cents], [9599, 9599, 0]);
  // Charged this month, its next is the month after's.
  h.charge("2026-12-26", 15.99, "Samplecast");
  assert.deepEqual(h.still("2026-12-27"), [["Example Phone", "2026-12-22", 8000, "late"]]);
  assert.ok(h.coming("2027-01-10").some((i) => i[0] === "Samplecast for two" && i[1] === "2027-01-28" && i[2] === 1599));
});

test("what is paused, cancelled or turned down is on neither, and comes back with it", () => {
  const h = household();
  h.monthly(20, 12, "Samplecast");
  const listed = [["Samplecast", "2026-12-20", 1200]];
  const { id } = h.act("confirm", { merchant: "samplecast" });
  for (const [action, back, rest] of [["pause", "resume", {}], ["cancel", "uncancel", {}], ["remove", "undo", { of: "remove", status: "active" }]] as const) {
    h.act(action, { id });
    assert.deepEqual([h.still(), h.coming(), h.month().spending.scheduled_cents], [[], [], 0], action);
    h.act(back, { id, ...rest });
    assert.deepEqual([h.still(), h.coming()], [listed, listed], back);
  }
  h.act("remove", { id });
  // What was paid is still in the month's figures, under the kind it always was: only what is expected gives way.
  h.charge("2026-12-13", 12, "Samplecast");
  assert.equal(h.month().spending.bills_cents + h.month().spending.subscriptions_cents, 1200);
});

test("one by the year is there only when its day is, one by the week each time, and one with no day not at all", () => {
  const h = household();
  const add = (name: string, cadence: string, next_charge_on: string | null, amount_cents = 5000) => h.act("add", { name, cadence, amount_cents, next_charge_on }).id;
  add("Near", "yearly", "2027-01-04");
  add("Far", "yearly", "2027-01-05");
  add("No day", "monthly", null);
  assert.deepEqual([h.still(), h.coming()], [[["Near", "2027-01-04", 5000]], [["Near", "2027-01-04", 5000]]]);
  add("Cleaner", "weekly", "2026-12-16", 900);
  const weekly = ["2026-12-16", "2026-12-23", "2026-12-30"].map((day) => ["Cleaner", day, 900]);
  assert.deepEqual([h.still(), h.coming()], [[...weekly, ["Near", "2027-01-04", 5000]], [...weekly, ["Near", "2027-01-04", 5000]]]);
  // A day past the three weeks but still this month is on Spending's, and not on the Overview's.
  assert.deepEqual(h.still("2026-12-01").filter((i) => i[0] === "Cleaner").length, 3);
  assert.deepEqual(h.coming("2026-12-01").filter((i) => i[0] === "Cleaner").length, 1);
});

test("one that is late says so, and stays until it is charged or its next day comes", () => {
  const h = household();
  h.act("add", { name: "Rent", cadence: "monthly", amount_cents: 150000, next_charge_on: "2026-11-28" });
  for (const day of ["2026-11-30", "2026-12-03", TODAY]) assert.deepEqual([h.still(day), h.coming(day)], [[["Rent", "2026-11-28", 150000, "late"]], [["Rent", "2026-11-28", 150000, "late"]]], day);
  h.charge("2026-12-04", 1500, "Rent");
  assert.deepEqual(h.still("2026-12-16"), [["Rent", "2026-12-28", 150000]]);
});

test("one person's view has what is in their name, by the owner that was given, and not what is joint", () => {
  const h = household();
  h.monthly(20, 12, "Samplecast", null, h.alex);
  h.monthly(21, 9, "Reads", null, h.sam);
  h.monthly(22, 80, "Example Phone");
  const ids = ["samplecast", "reads", "example phone"].map((merchant) => h.act("confirm", { merchant }).id);
  const names = (who?: string) => { assert.deepEqual(h.still(TODAY, who), h.coming(TODAY, who)); return h.coming(TODAY, who).map((i) => i[0]); };
  assert.deepEqual([names(), names("Alex"), names("Sam")], [["Samplecast", "Reads", "Example Phone"], ["Samplecast"], ["Reads"]]);
  h.act("set_owner", { id: ids[0], owner: "Sam" });
  h.act("set_owner", { id: ids[2], owner: "Alex" });
  assert.deepEqual([names(), names("Alex"), names("Sam")], [["Samplecast", "Reads", "Example Phone"], ["Example Phone"], ["Samplecast", "Reads"]]);
});

test("confirming everything in the demo changes neither tile, and a month that is over is never touched", () => {
  const db = openDb(seedDemo(after));
  const at = (month: string, who?: string) => monthOverview(db, month, DEMO_TODAY, who) as unknown as Overview;
  const look = (d: Overview) => [stillToCome(d)?.items, d.home.upcoming?.items.map(({ basis, ...i }) => i), d.spending.scheduled_cents];
  const [now, past] = [look(at("2026-12")), at("2026-11")];
  for (const s of recurringList(db, DEMO_TODAY).suggestions) if (s.why === "monthly") changeRecurring(db, { action: "confirm", merchant: s.merchant }, DEMO_TODAY);
  assert.ok(recurringList(db, DEMO_TODAY).bill.items.length + recurringList(db, DEMO_TODAY).subscription.items.length >= 14);
  assert.deepEqual(look(at("2026-12")), now);
  assert.deepEqual(at("2026-11"), past);
});
