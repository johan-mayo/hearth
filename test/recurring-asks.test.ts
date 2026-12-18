// What Hearth asks about an item on the Recurring list: whether another price is the price now, and whether a
// subscription is still used. Asking changes nothing, and neither does not answering. Made-up households only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { changeRecurring } from "../src/recurring-actions.ts";
import { monthOverview } from "../src/overview.ts";
import { recurringItems, recurringList } from "../src/recurring.ts";
import { everything } from "./helpers/older.ts";
import { renewals } from "./helpers/renewals.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-asks-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14";
let n = 0;

function household() {
  const h = renewals(join(dir, `h${n++}.db`));
  const act = (action: string, fields: Record<string, unknown> = {}, day = TODAY) => changeRecurring(h.db, { action, ...fields }, day);
  /** Undoes what `done` is the answer to. */
  const back = (done: { id: number; receipt: string | null }, day = TODAY) => act("undo", { id: done.id, receipt: done.receipt }, day);
  const item = (id: number, day = TODAY, who?: string) => recurringItems(h.db, day, who).find((i) => i.id === id)!;
  const price = (id: number, day = TODAY) => { const p = item(id, day).price; return p && [p.was_cents, p.now_cents]; };
  const nudge = (id: number, day = TODAY, who?: string) => item(id, day, who)?.nudge ?? null;
  const refused = (status: number, f: () => unknown) => assert.throws(f, (err: unknown) => { assert.equal((err as { status: number }).status, status, (err as Error).message); return true; });
  return { ...h, act, back, item, price, nudge, refused };
}

// ── Prices ───────────────────────────────────────────────────────────────────

test("another price is asked about past 50 cents and 2 percent both, up or down, and not before", () => {
  for (const [was, now, asked] of [
    [10, 10.5, false], [10, 10.51, true], [10, 9.5, false], [10, 9.49, true], [10, 10, false],
    // Two percent of $100 is $2, which is more than 50 cents.
    [100, 101.9, false], [100, 102, false], [100, 102.01, true], [100, 98, false], [100, 97.99, true],
    // Less than half of it is a part of it, and a good deal more is still a rise.
    [100, 49.99, false], [100, 50, true], [10, 31, true],
  ] as const) {
    const h = household();
    const id = h.keep({ name: "Samplecast", merchant: "samplecast", amount_cents: was * 100 });
    h.monthly(3, was, "Samplecast", null, h.joint, 4, 1);
    h.charge("2026-12-03", now, "Samplecast");
    assert.deepEqual(h.price(id), asked ? [was * 100, Math.round(now * 100)] : null, `${was} to ${now}`);
  }
});

test("a price that is asked about is one of the things to check, in the current month, until it is answered", () => {
  const h = household();
  const id = h.keep({ name: "Samplecast", merchant: "samplecast", amount_cents: 1000 });
  h.monthly(3, 10, "Samplecast");
  const toCheck = (month = "2026-12", who?: string) => monthOverview(h.db, month, TODAY, who).home.to_check;
  assert.equal(toCheck(), 0);
  h.charge("2026-12-03", 12.99, "Samplecast");
  assert.deepEqual([toCheck(), toCheck("2026-11")], [1, 0]);
  h.act("keep_price", { id, amount_cents: 1299 });
  assert.equal(toCheck(), 0);
});

test("a refund, a charge in parts, a second thing bought there, and a bill that is never the same are not a new price", () => {
  const h = household();
  const keep = (name: string, dollars: number, cadence = "monthly") => h.keep({ name, merchant: name.toLowerCase(), amount_cents: dollars * 100, cadence });
  const [refund, parts, second, varies, weekly, yearly] = [keep("Refund", 20), keep("Parts", 20), keep("Second", 20), keep("Varies", 90), keep("Weekly", 8, "weekly"), keep("Yearly", 120, "yearly")];
  h.monthly(3, 20, "Refund");
  h.charge("2026-12-05", -15, "Refund");
  h.monthly(3, 20, "Parts");
  for (const day of ["2026-12-03", "2026-12-06"]) h.charge(day, 12, "Parts");
  h.monthly(3, 20, "Second");
  h.charge("2026-12-03", 20, "Second");
  h.charge("2026-12-09", 35, "Second");
  for (const [month, dollars] of [["08", 81], ["09", 97], ["10", 88], ["11", 104], ["12", 119]] as const) h.charge(`2026-${month}-11`, dollars, "Varies");
  assert.deepEqual([refund, parts, second, varies].map((id) => h.price(id)), [null, null, null, null]);
  // The week before is another time round, and so is the year before.
  h.charge("2026-12-03", 8, "Weekly");
  h.charge("2026-12-10", 9, "Weekly");
  h.charge("2025-12-08", 120, "Yearly");
  h.charge("2026-12-08", 139, "Yearly");
  assert.deepEqual([h.price(weekly), h.price(yearly)], [[800, 900], [12000, 13900]]);
});

test("nothing changes until the new price is accepted, and accepting it can be undone", () => {
  const h = household();
  h.monthly(3, 10, "Samplecast");
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.charge("2026-12-03", 12.99, "Samplecast");
  const stored = () => everything(h.db, ["recurring_items", "recurring_nudges"]);
  const before = stored();
  for (let i = 0; i < 2; i++) assert.deepEqual([h.price(id), h.item(id).amount_cents, recurringList(h.db, TODAY).totals.monthly_cents], [[1000, 1299], 1000, 1000]);
  assert.deepEqual(stored(), before);
  // Only the price that was shown can be accepted.
  h.refused(409, () => h.act("accept_price", { id, amount_cents: 1300 }));
  const accepted = h.act("accept_price", { id, amount_cents: 1299 });
  const { item } = accepted;
  assert.deepEqual([item!.amount_cents, item!.price, recurringList(h.db, TODAY).totals.monthly_cents], [1299, null, 1299]);
  h.refused(409, () => h.act("accept_price", { id, amount_cents: 1299 }));
  // The old price is the one that was kept here. A request can't name one.
  for (const more of [{ amount_cents: 1 }, { amount_cents: 1000 }, { of: "accept_price" }]) h.refused(400, () => h.act("undo", { id, receipt: accepted.receipt, ...more }));
  assert.equal(h.item(id).amount_cents, 1299);
  h.back(accepted);
  assert.deepEqual([h.item(id).amount_cents, h.price(id)], [1000, [1000, 1299]]);
  assert.deepEqual(stored(), before);
  h.refused(409, () => h.back(accepted));
});

test("a price typed by hand after a new one was accepted stays when that is undone late, even if it is the same", () => {
  for (const typed of [1499, 1299]) {
    const h = household();
    h.monthly(3, 10, "Samplecast");
    const { id } = h.act("confirm", { merchant: "samplecast" });
    h.charge("2026-12-03", 12.99, "Samplecast");
    const accepted = h.act("accept_price", { id, amount_cents: 1299 });
    h.act("edit", { id, amount_cents: typed });
    h.refused(409, () => h.back(accepted));
    assert.equal(h.item(id).amount_cents, typed);
  }
});

test("a price that was turned down is not asked about again, and a later one is", () => {
  const h = household();
  h.monthly(3, 10, "Samplecast");
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.charge("2026-12-03", 12.99, "Samplecast");
  const kept = h.act("keep_price", { id, amount_cents: 1299 });
  assert.deepEqual([h.item(id).amount_cents, h.price(id)], [1000, null]);
  h.back(kept);
  assert.deepEqual(h.price(id), [1000, 1299]);
  h.act("keep_price", { id, amount_cents: 1299 });
  h.charge("2027-01-03", 12.99, "Samplecast");
  assert.equal(h.price(id, "2027-01-04"), null);
  h.charge("2027-02-03", 14.99, "Samplecast");
  assert.deepEqual(h.price(id, "2027-02-04"), [1000, 1499]);
  // Paused or cancelled, there is nothing to ask.
  h.act("pause", { id }, "2027-02-04");
  assert.equal(h.price(id, "2027-02-04"), null);
});

test("a price typed in is not questioned for the charge before it, and is for a later one", () => {
  const h = household();
  h.monthly(3, 10, "Samplecast");
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.act("edit", { id, amount_cents: 1500 });
  assert.equal(h.price(id), null);
  h.charge("2026-12-03", 18, "Samplecast");
  assert.deepEqual(h.price(id), [1500, 1800]);
  // While one is being asked about, a slip of the keys and its way back leave the question standing.
  h.act("edit", { id, amount_cents: 150000 });
  h.act("edit", { id, amount_cents: 1500 });
  assert.deepEqual(h.price(id), [1500, 1800]);
});

// ── Still using this? ────────────────────────────────────────────────────────

test("a subscription charged six months running that nobody has touched is asked about; any change to it, or a gap, and it is not", () => {
  const h = household();
  for (const [name, months] of [["Six", 6], ["Five", 5], ["Seven", 7], ["Eight", 8]] as const) h.monthly(3, 10, name, "Streaming", h.joint, months);
  // Six months in all, but not in a row.
  for (const month of ["05", "06", "07", "09", "10", "11"]) h.charge(`2026-${month}-03`, 10, "Gapped");
  const keep = (name: string, fields = {}) => h.keep({ name, merchant: name.toLowerCase(), ...fields });
  const [six, five, seven, gap] = [keep("Six"), keep("Five"), keep("Seven"), keep("Gapped")];
  assert.deepEqual([six, five, seven, gap].map((id) => h.nudge(id)?.months), [6, undefined, 7, undefined]);
  assert.deepEqual(h.nudge(six), { kinds: ["unused"], months: 6, same_as: [] });
  // This month's charge not being in yet is no gap, and two months without one is.
  assert.equal(h.nudge(six, "2027-01-20"), null);

  for (const [action, fields, back] of [["edit", { name: "Other" }], ["move", { section: "subscription" }], ["pause", {}, "resume"], ["set_owner", { owner: "Sam" }], ["edit", { amount_cents: 1100 }]] as [string, object, string?][]) {
    const id = keep("Eight");
    assert.equal(h.nudge(id)?.months, 8);
    h.act(action, { id, ...fields });
    if (back) h.act(back, { id });
    assert.equal(h.nudge(id), null, action);
    h.act("remove", { id });
  }
  // A bill, a yearly one, and one that is not active are never asked about.
  h.db.prepare("UPDATE recurring_items SET section = 'bill' WHERE id = ?").run(six);
  h.db.prepare("UPDATE recurring_items SET cadence = 'yearly' WHERE id = ?").run(seven);
  assert.deepEqual([h.nudge(six), h.nudge(seven)], [null, null]);
  h.db.prepare("UPDATE recurring_items SET section = 'subscription', status = 'paused' WHERE id = ?").run(six);
  assert.equal(h.nudge(six), null);
});

test("two subscriptions in one category are asked about by name, but not for a category that says nothing", () => {
  const h = household();
  const keep = (name: string, category: string | null, fields = {}) => h.keep({ name, merchant: name.toLowerCase(), category, ...fields });
  const [a, b] = [keep("Demotune", "Music"), keep("Chord", " music ")];
  assert.deepEqual([h.nudge(a), h.nudge(b)], [{ kinds: ["duplicate"], months: 0, same_as: ["Chord"] }, { kinds: ["duplicate"], months: 0, same_as: ["Demotune"] }]);
  for (const [name, category] of [["U1", null], ["U2", null], ["V1", "Uncategorised"], ["V2", "uncategorised"], ["W1", "Subscriptions"], ["W2", "Subscriptions"]] as const) assert.equal(h.nudge(keep(name, category)), null, name);
  // The same merchant on two cards is one thing paid for twice, not two of a kind; nor is a bill, or one that has been cancelled.
  const twin = h.keep({ name: "Samplecast", merchant: "samplecast", category: "Video", account_id: h.alex });
  h.keep({ name: "Samplecast", merchant: "samplecast", category: "Video", account_id: h.sam });
  keep("Cable", "Video", { section: "bill" });
  assert.equal(h.nudge(twin), null);
  h.act("cancel", { id: b });
  assert.equal(h.nudge(a), null);
});

test("in one person's view the other's subscriptions are not named", () => {
  const h = household();
  const mine = h.keep({ name: "Demotune", merchant: "demotune", category: "Music", account_id: h.alex });
  h.keep({ name: "Chord", merchant: "chord", category: "Music", account_id: h.sam });
  assert.deepEqual([h.nudge(mine)?.same_as, h.nudge(mine, TODAY, "Alex")], [["Chord"], null]);
});

test("still using it is for good, snoozing is for three months, neither touches the item, and both can be undone", () => {
  const h = household();
  h.monthly(3, 10, "Demotune", "Music", h.joint, 8);
  const { id } = h.act("confirm", { merchant: "demotune" });
  h.keep({ name: "Chord", merchant: "chord", category: "Music" });
  const row = () => everything(h.db, ["recurring_items"]).recurring_items;
  const was = row();
  const both = { kinds: ["unused", "duplicate"], months: 8, same_as: ["Chord"] };
  assert.deepEqual(h.nudge(id), both);

  const snoozed = h.act("nudge_snooze", { id, kinds: both.kinds });
  assert.equal(h.nudge(id), null);
  h.back(snoozed);
  assert.deepEqual(h.nudge(id), both);
  h.act("nudge_snooze", { id, kinds: both.kinds });
  for (const month of ["2026-12", "2027-01", "2027-02", "2027-03"]) h.charge(`${month}-03`, 10, "Demotune", "Music");
  assert.equal(h.nudge(id, "2027-03-13"), null);
  assert.deepEqual(h.nudge(id, "2027-03-14"), { ...both, months: 12 });

  h.act("nudge_still_using", { id, kinds: ["unused"] }, "2027-03-14");
  assert.deepEqual(h.nudge(id, "2027-03-14")?.kinds, ["duplicate"]);
  const used = h.act("nudge_still_using", { id, kinds: ["duplicate"] }, "2027-03-14");
  for (const day of ["2027-03-14", "2027-04-01"]) assert.equal(h.nudge(id, day), null);
  h.refused(409, () => h.act("nudge_snooze", { id, kinds: ["unused"] }));
  // An undo takes back the one answer it belongs to: the snooze is long past undoing, and "unused" stays answered.
  h.refused(409, () => h.back(snoozed, "2027-03-14"));
  h.back(used, "2027-03-14");
  assert.deepEqual(h.nudge(id, "2027-03-14")?.kinds, ["duplicate"]);
  assert.deepEqual(row(), was);
});
