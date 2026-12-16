// The Spending page's own arithmetic (web/src/spending-figures.ts) and how a chart places its writing
// (web/src/axis.ts), on made-up months, and every figure of the page against what the server sends for the demo.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { openReadOnly } from "../src/db.ts";
import { monthOverview } from "../src/overview.ts";
import type { MonthCharge, Overview, Spending } from "../web/src/api.ts";
import { keepBetween, labelEvery, wordsWidth } from "../web/src/axis.ts";
import { largestRemainder } from "../web/src/donut.ts";
import { money } from "../web/src/format.ts";
import { WIDE, againstUsual, byCategory, byDay, categorySlices, daysCovered, evidence, narrowed, opening, stillToCome, type Narrowing } from "../web/src/spending-figures.ts";
import { story } from "../web/src/story.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
type Compared = NonNullable<Spending["compared"]>;
const compared = (rows: [string, number, number][]): Compared => ({
  months: ["2026-11"], through_day: 14, spent_cents: sum(rows.map((r) => r[1])), usual_cents: sum(rows.map((r) => r[2])),
  by_category: rows.map(([category, amount_cents, usual_cents]) => ({ category, amount_cents, usual_cents, change_cents: amount_cents - usual_cents })),
});

// ── Against usual ────────────────────────────────────────────────────────────

test("against usual: furthest from it first, whichever way, and what did not move apart, dearest first", () => {
  const { moved, same } = againstUsual(compared([["Gas", 4900, 8100], ["Dining", 29800, 21200], ["Phone", 9099, 9000], ["Housing", 285000, 285000], ["Groceries", 37100, 66000], ["Travel", 5000, 0], ["Books", 9100, 9000]]));
  assert.deepEqual(moved.map((r) => [r.category, r.over, r.size_cents]), [["Groceries", false, 28900], ["Dining", true, 8600], ["Travel", true, 5000], ["Gas", false, 3200], ["Books", true, 100]]);
  // A dollar is a move; a cent less is not, and is named as being as usual.
  assert.deepEqual(same, [{ category: "Housing", amount_cents: 285000 }, { category: "Phone", amount_cents: 9099 }]);
  assert.deepEqual(moved.find((r) => r.category === "Travel"), { category: "Travel", amount_cents: 5000, usual_cents: 0, size_cents: 5000, over: true });
});

test("against usual: the same size goes by name, and nothing moved is nothing to draw", () => {
  assert.deepEqual(againstUsual(compared([["Zoo", 2000, 0], ["Art", 0, 2000]])).moved.map((r) => r.category), ["Art", "Zoo"]);
  assert.deepEqual(againstUsual(compared([["Housing", 100, 100]])), { moved: [], same: [{ category: "Housing", amount_cents: 100 }] });
  assert.deepEqual(againstUsual(compared([])), { moved: [], same: [] });
});

// ── What the page opens with ─────────────────────────────────────────────────

test("the opening names the days, what was spent in them, and how far that is from usual", () => {
  const open = (day: number, c: Partial<Compared> | null, in_progress = true) => opening({
    month: "2026-12", as_of: `2026-12-${String(day).padStart(2, "0")}`, in_progress,
    spending: { spent_cents: 459200, compared: c && { ...compared([["Dining", 459200, 487200]]), through_day: in_progress ? day : null, ...c } } as Spending,
  });
  assert.deepEqual(open(14, {}), { spent_cents: 459200, days: "December 1–14", off: { cents: -28000, against: "a usual first half" } });
  for (const [day, against] of [[1, "first day"], [5, "first 5 days"], [12, "first 12 days"], [13, "first half"], [15, "first half"], [16, "first 16 days"]] as const) assert.equal(open(day, {})!.off!.against, `a usual ${against}`);
  assert.deepEqual(open(31, {}, false), { spent_cents: 459200, days: "December", off: { cents: -28000, against: "a usual month" } });
  // A first month has nothing to compare with, and neither has one whose usual is nothing.
  assert.equal(open(14, null).off, null);
  assert.equal(open(14, { usual_cents: 0 }).off, null);
});

// ── The list, and what narrows it ────────────────────────────────────────────

let id = 0;
const charge = (posted_on: string, name: string, amount_cents: number, category: string | null, more: Partial<MonthCharge> = {}): MonthCharge => ({ id: ++id, posted_on, name, amount_cents, category, account: "Checking", kind: "adhoc", merchant: name.toLowerCase(), basis: "inferred", ...more });
const LIST = [
  charge("2026-12-09", "Sample Bistro", 4200, "Dining", { account: "Alex Card" }),
  charge("2026-12-09", "Demo Grocer", 1800, "Groceries"),
  charge("2026-12-05", "Demo Cloud", 1000, "Subscriptions", { kind: "subscription" }),
  charge("2026-12-03", "Demo Mystery", 700, null),
  charge("2026-12-01", "Sample Apartments", 285000, "Housing", { kind: "bill" }),
];

test("the list is narrowed by kind, category, account and name, each alone and all together, and keeps its order", () => {
  const names = (by: Partial<Narrowing>) => narrowed(LIST, { ...WIDE, ...by }).map((c) => c.name);
  assert.deepEqual(narrowed(LIST, WIDE), LIST);
  assert.deepEqual(names({ show: "recurring" }), ["Demo Cloud", "Sample Apartments"]);
  assert.deepEqual(names({ show: "adhoc" }), ["Sample Bistro", "Demo Grocer", "Demo Mystery"]);
  assert.deepEqual(names({ category: "Dining" }), ["Sample Bistro"]);
  assert.deepEqual(names({ category: "Uncategorised" }), ["Demo Mystery"], "one with no category is under the name the page gives it");
  assert.deepEqual(names({ account: "Alex Card" }), ["Sample Bistro"]);
  assert.deepEqual(names({ q: "  DEMO " }), ["Demo Grocer", "Demo Cloud", "Demo Mystery"]);
  assert.deepEqual(names({ q: ".*" }), [], "what is typed is text and not a pattern");
  assert.deepEqual(names({ show: "adhoc", q: "demo", account: "Checking", category: "Groceries" }), ["Demo Grocer"]);
  assert.deepEqual(names({ show: "recurring", category: "Dining" }), []);
});

test("charges by day and by category add up to the charges", () => {
  assert.deepEqual(byDay(LIST).map((x) => [x.day, x.total_cents, x.charges.length]), [["2026-12-09", 6000, 2], ["2026-12-05", 1000, 1], ["2026-12-03", 700, 1], ["2026-12-01", 285000, 1]]);
  assert.deepEqual(byCategory(LIST), [{ category: "Housing", amount_cents: 285000 }, { category: "Dining", amount_cents: 4200 }, { category: "Groceries", amount_cents: 1800 }, { category: "Subscriptions", amount_cents: 1000 }, { category: "Uncategorised", amount_cents: 700 }]);
  assert.deepEqual([byDay([]), byCategory([])], [[], []]);
});

// ── A charge among the earlier ones ──────────────────────────────────────────

test("the chart beside an unusual charge runs from the first month to this one, and everything on it is inside it", () => {
  const was = (posted_on: string, amount_cents: number) => ({ posted_on, amount_cents });
  const e = evidence({ posted_on: "2026-12-05", amount_cents: 9900, usual_cents: 3400, earlier: [was("2026-10-01", 2000), was("2026-11-15", 3400), was("2026-11-28", 8000)] });
  assert.deepEqual(e.months.map((m) => m.label), ["Oct", "Nov", "Dec"]);
  assert.equal(e.before[0]!.x, 0);
  // Later is further along, dearer is higher, and the usual is level with a charge of that size.
  assert.ok(e.before[0]!.x < e.before[1]!.x && e.before[1]!.x < e.before[2]!.x && e.before[2]!.x < e.charge.x);
  assert.ok(e.charge.y > e.before[2]!.y && e.before[1]!.y === e.usual);
  assert.equal(e.ticks[0]!.cents, 0);
  for (const at of [...e.before.flatMap((s) => [s.x, s.y]), e.charge.x, e.charge.y, e.usual, ...e.ticks.map((t) => t.y), ...e.months.map((m) => m.x)]) assert.ok(at >= 0 && at <= 100, String(at));
  // Any size of charge has a few lines across it, and a year of months is named every other one, this one among them.
  for (const cents of [2000, 9900, 45000, 1_234_500, 98_765_432]) {
    const n = evidence({ posted_on: "2026-12-05", amount_cents: cents, usual_cents: cents / 2, earlier: [was("2025-12-20", cents / 2)] });
    assert.ok(n.ticks.length >= 2 && n.ticks.length <= 4, `${cents}: ${n.ticks.length} lines`);
    assert.deepEqual([n.months.length, n.months.at(-1)!.label], [7, "Dec"]);
  }
});

// ── Still to come ────────────────────────────────────────────────────────────

type Up = NonNullable<Overview["home"]["upcoming"]>;
const bill = (name: string, date: string, amount_cents: number, status: "paid" | "scheduled" = "scheduled", overdue = false): Spending["bills"][number] => ({ name, merchant: name.toLowerCase(), kind: "bill", basis: "inferred", amount_cents, date, status, overdue });
const due = (name: string, expected_on: string, amount_cents: number, state: Up["items"][number]["state"] = "upcoming"): Up["items"][number] => ({ name, merchant: name.toLowerCase(), kind: "bill", expected_on, amount_cents, state, basis: "inferred" });
const coming = (scheduled: Spending["bills"], items: Up["items"], through: string, subscriptions: Spending["subscriptions"] = []) =>
  stillToCome({ month: "2026-12", spending: { bills: scheduled, subscriptions }, home: { upcoming: { items, total_cents: sum(items.map((i) => i.amount_cents)), through, est_tax: null, cash_cover: null } } });

test("still to come: what is on both lists is there once, what is on either is there, and it is in order", () => {
  const c = coming(
    [bill("Power", "2026-12-15", 11900), bill("Rent", "2026-12-01", 285000, "paid"), bill("Water", "2026-12-31", 4000), bill("Late Phone", "2026-12-03", 9000, "scheduled", true)],
    [due("Late Phone", "2026-12-03", 9000, "expected_not_seen"), due("Power", "2026-12-15", 11900), due("Rent", "2026-12-26", 285000)], "2026-12-26",
  )!;
  // Water is past the three weeks but still this month; Rent has been paid and is only its next one.
  assert.deepEqual(c.items.map((i) => [i.name, i.expected_on, i.late]), [["Late Phone", "2026-12-03", true], ["Power", "2026-12-15", false], ["Rent", "2026-12-26", false], ["Water", "2026-12-31", false]]);
  assert.deepEqual([c.total_cents, c.this_month_cents, c.through], [309900, 309900, "2026-12-31"]);
});

test("still to come: two alike are two, a name the server tidied is still the same charge, and next month is apart", () => {
  const c = coming(
    [bill("Cloud 12345678", "2026-12-20", 1000), bill("Music", "2026-12-20", 1000), bill("Third", "2026-12-20", 1000)],
    [due("Cloud", "2026-12-20", 1000), due("Music", "2026-12-20", 1000), due("Rent", "2027-01-01", 285000)], "2027-01-04",
  )!;
  assert.equal(c.items.length, 4);
  assert.deepEqual(c.items.slice(0, 2).map((i) => i.name), ["Cloud", "Music"]);
  assert.deepEqual([c.total_cents, c.this_month_cents, c.through], [288000, 3000, "2027-01-04"]);
  // The same amount on the same day as a subscription is another charge, not the bill again.
  const other = coming([], [due("Gym", "2026-12-20", 1000)], "2027-01-04", [{ ...bill("Gym Plus", "2026-12-20", 1000), kind: "subscription" }])!;
  assert.deepEqual(other.items.map((i) => i.name), ["Gym", "Gym Plus"]);
});

test("still to come: nothing expected is an empty list, and a month that is over has none", () => {
  assert.deepEqual(coming([], [], "2027-01-04"), { items: [], total_cents: 0, this_month_cents: 0, through: "2027-01-04" });
  assert.equal(stillToCome({ month: "2026-11", spending: { bills: [bill("Rent", "2026-11-01", 285000, "paid")], subscriptions: [] }, home: { upcoming: null } }), null);
  assert.equal(stillToCome({ month: "2028-02", spending: { bills: [], subscriptions: [] }, home: { upcoming: { items: [], total_cents: 0, through: "2028-02-22", est_tax: null, cash_cover: null } } })!.through, "2028-02-29");
});

// ── Categories ───────────────────────────────────────────────────────────────

test("a part of the whole is shared out to the point", () => {
  assert.deepEqual(largestRemainder([100, 90, 70, 49], 7), [2, 2, 2, 1]);
  assert.deepEqual(largestRemainder([1, 1, 1], 2), [1, 1, 0]);
  assert.deepEqual(largestRemainder([3, 1], 0), [0, 0]);
});

// ── The page against the demo ────────────────────────────────────────────────

const db = openReadOnly(seedDemo(after));
after(() => db.close());
const demo = (month: string, owner?: string) => monthOverview(db, month, DEMO_TODAY, owner) as unknown as Overview;

test("on the demo every figure is one the server sent, and they agree with each other", () => {
  for (const [month, owner] of [["2026-12", undefined], ["2026-12", "Alex"], ["2026-12", "Sam"], ["2026-11", undefined], ["2026-06", undefined], ["2026-06", "Sam"]] as const) {
    const about = `${month} ${owner ?? "together"}`;
    const d = demo(month, owner), s = d.spending;
    const open = opening(d);
    assert.equal(open.spent_cents, s.spent_cents, about);
    assert.equal(sum(byDay(d.home.charges).map((x) => x.total_cents)), s.spent_cents, `${about}: the days of the list are all of it`);
    // The categories of the list are the ones the server counted, whatever the list is narrowed to.
    assert.deepEqual(byCategory(d.home.charges), s.by_category.map((c) => ({ category: c.category, amount_cents: c.amount_cents })), about);
    assert.equal(sum(narrowed(d.home.charges, { ...WIDE, show: "recurring" }).map((c) => c.amount_cents)), s.bills_cents + s.subscriptions_cents, about);
    assert.equal(sum(narrowed(d.home.charges, { ...WIDE, show: "adhoc" }).map((c) => c.amount_cents)), s.adhoc_cents, about);
    for (const c of d.home.unusual) assert.ok(d.home.charges.some((x) => x.id === c.transaction_id), `${about}: what is flagged is on the list`);
    assert.equal(sum(categorySlices(s.by_category).map((x) => x.value)), s.spent_cents, about);
    if (s.compared) {
      const { moved, same } = againstUsual(s.compared);
      assert.equal(moved.length + same.length, s.compared.by_category.length, about);
      const told = story({ month, in_progress: d.in_progress, spent_cents: s.spent_cents, compared: s.compared, who: d.viewing });
      if (told.amount) assert.ok(told.amount.startsWith(money(Math.abs(open.off!.cents))), `${about}: Overview and Spending say the same, ${told.text}`);
      assert.deepEqual(told.chips.map((c) => c.category), moved.slice(0, 4).map((r) => r.category), about);
    }
    const next = stillToCome(d);
    assert.equal(next === null, !d.in_progress, about);
    if (next) {
      assert.equal(next.this_month_cents, s.scheduled_cents, `${about}: this month's part is what the headline figure says`);
      const scheduled = [...s.bills, ...s.subscriptions].filter((i) => i.status === "scheduled");
      const later = d.home.upcoming!.items.filter((i) => !i.expected_on.startsWith(month));
      assert.equal(next.items.length, scheduled.length + later.length, `${about}: no charge is there twice and none is missing`);
      assert.equal(next.total_cents, sum([...scheduled, ...later].map((i) => i.amount_cents)), about);
    }
  }
});

test("the demo's fortnight, in the words and figures the design has", () => {
  const d = demo("2026-12"), s = d.spending;
  assert.equal(daysCovered(d), "Dec 1–14");
  assert.equal(daysCovered(d, "December"), "December 1–14");
  assert.equal(daysCovered(demo("2026-11")), "Nov");
  const { spent_cents, days, off } = opening(d);
  assert.deepEqual([money(spent_cents), days, money(off!.cents), off!.against], ["$4,592", "December 1–14", "-$280", "a usual first half"]);
  assert.deepEqual([s.bills_cents, s.subscriptions_cents, s.adhoc_cents, s.scheduled_cents].map(money), ["$3,652", "$122", "$818", "$145"]);
  assert.deepEqual(byCategory(d.home.charges).map((c) => `${c.category} ${money(c.amount_cents)}`), ["Housing $2,850", "Loan $500", "Groceries $371", "Dining $298", "Insurance $142", "Subscriptions $122", "Other $100", "Phone $90", "Internet $70", "Gas $49"]);
});

test("a few cents below nothing is written as nothing", () => {
  assert.deepEqual([money(-0), money(-49), money(-50), money(0), money(-100)], ["$0", "$0", "$0", "$0", "-$1"]);
});

// ── A chart's writing ────────────────────────────────────────────────────────

test("labels along an axis: as many as fit, evenly spaced, the last always there, at any size of text", () => {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec so far"];
  let most = 0;
  for (const width of [200, 262, 320, 700, 1300]) for (const digit of [6.9, 8, 10.3, 14]) {
    const slot = (width - 60) / months.length;
    const spans = months.map((m, i) => {
      const size = wordsWidth(m, { digit });
      const at = keepBetween(60 + slot * (i + 0.5), size, 0, width);
      assert.ok(at - size / 2 >= -1e-9 && at + size / 2 <= width + 1e-9, "a label is whole");
      return { from: at - size / 2, to: at + size / 2 };
    });
    const step = labelEvery(spans);
    const shown = spans.filter((_, i) => (months.length - 1 - i) % step === 0);
    assert.equal(shown.at(-1), spans.at(-1));
    for (let i = 1; i < shown.length; i++) assert.ok(shown[i]!.from - shown[i - 1]!.to >= 6, `${width}px at ${digit}: two labels touch`);
    // One step closer would not have done.
    if (step > 1) { const closer = spans.filter((_, i) => (months.length - 1 - i) % (step - 1) === 0); assert.ok(closer.some((s, i) => i > 0 && s.from - closer[i - 1]!.to < 6)); }
    most = Math.max(most, shown.length);
  }
  assert.equal(most, 12, "with room for all of them, all of them are there");
  assert.deepEqual([labelEvery([]), labelEvery([{ from: 0, to: 50 }])], [1, 1]);
  // No room even for two: only the last.
  assert.equal(labelEvery([{ from: 0, to: 50 }, { from: 20, to: 70 }, { from: 40, to: 90 }]), 3);
});

test("something wider than its chart is centred in it, and a wide letter is counted as one", () => {
  assert.equal(keepBetween(10, 300, 0, 200), 100);
  assert.deepEqual([keepBetween(5, 40, 0, 200), keepBetween(100, 40, 0, 200), keepBetween(199, 40, 0, 200)], [20, 100, 180]);
  assert.ok(wordsWidth("$10M", { digit: 7 }) > wordsWidth("$10K", { digit: 7 }));
  assert.ok(Math.abs(wordsWidth("12345", { digit: 14 }) - 2 * wordsWidth("12345", { digit: 7 })) < 1e-9, "twice the text, twice the room");
});
