// The sentence the Overview opens with (web/src/story.ts): every branch, word for word.
import { test } from "node:test";
import assert from "node:assert/strict";
import { story, type StoryInput } from "../web/src/story.ts";

type Change = [string, number];
/** A month against its usual, in cents. The comparison's total is what was spent, unless said otherwise. */
const month = (spent: number, usual: number | null, changes: Change[] = [], more: Partial<StoryInput> = {}): StoryInput => ({
  month: "2026-12", in_progress: true, spent_cents: spent,
  compared: usual === null ? null : { through_day: 14, spent_cents: spent, usual_cents: usual, by_category: changes.map(([category, change_cents]) => ({ category, change_cents })) },
  ...more,
});
const past = { month: "2026-11", in_progress: false };
const CHANGES: Change[] = [["Groceries", -28900], ["Shopping", -13400], ["Other", 8900], ["Dining", 8600]];

test("under the usual pace, and what is behind it", () => {
  const s = story(month(459200, 487200, CHANGES));
  assert.equal(s.text, "You're $280 under your usual pace. Groceries are doing the heavy lifting.");
  assert.deepEqual([s.before, s.amount, s.after], ["You're ", "$280 under", " your usual pace. Groceries are doing the heavy lifting."]);
  assert.equal(s.compared, true);
});

test("over it, and the biggest push is the largest rise, not the largest change", () => {
  assert.equal(story(month(520000, 480000, [["Groceries", -50000], ["Dining", 49000], ["Travel", 41000]])).text, "You're $400 over your usual pace. Dining is the biggest push.");
});

test("near enough to usual is on pace: it takes both 5% and $20", () => {
  const on = "You're right on your usual pace.";
  const text = (spent: number, usual: number) => story(month(spent, usual)).text;
  assert.equal(text(100000, 100000), on);
  // 5% of $1,000 is $50.
  assert.equal(text(95001, 100000), on);
  assert.equal(text(95000, 100000), "You're $50 under your usual pace.");
  assert.equal(text(104999, 100000), on);
  assert.equal(text(105000, 100000), "You're $50 over your usual pace.");
  // A small month: well past 5%, but under $20 until it is not.
  assert.equal(text(8001, 10000), on);
  assert.equal(text(8000, 10000), "You're $20 under your usual pace.");
  // On pace overall can still hide two that cancel out, so the chips stay.
  assert.equal(story(month(100000, 100000, [["Dining", 9000], ["Gas", -9000]])).chips.length, 2);
});

test("a past month is told in the past tense", () => {
  assert.equal(story(month(459200, 487200, CHANGES, past)).text, "You finished November $280 under your usual. Groceries did the heavy lifting.");
  assert.equal(story(month(520000, 480000, [["Dining", 40000]], past)).text, "You finished November $400 over your usual. Dining was the biggest push.");
  assert.equal(story(month(520000, 480000, [["Groceries", 40000]], past)).text, "You finished November $400 over your usual. Groceries were the biggest push.");
  assert.equal(story(month(480000, 480000, [], past)).text, "November came in right on your usual.");
  assert.equal(story(month(480000, null, [], past)).text, "You spent $4,800 in November.");
  assert.equal(story(month(0, null, [], past)).text, "No spending on record for November.");
});

test("with nothing to compare with, it says what was spent and no more", () => {
  const s = story(month(123456, null));
  assert.equal(s.text, "You've spent $1,235 so far in December.");
  assert.deepEqual([s.chips, s.compared], [[], false]);
  // Earlier months with nothing spent by this day are no usual either.
  assert.equal(story(month(123456, 0, [["Dining", 123456]])).text, "You've spent $1,235 so far in December.");
});

test("nothing posted yet is said plainly, whatever is usual by now", () => {
  assert.equal(story(month(0, null)).text, "Nothing has posted yet in December.");
  assert.equal(story(month(0, 480000, [["Housing", -285000]])).text, "Nothing has posted yet in December.");
});

test("one person's view is about that person", () => {
  const text = (spent: number, usual: number | null, changes: Change[] = [], more = {}) => story(month(spent, usual, changes, { who: "Alex", ...more })).text;
  assert.equal(text(20000, 30000, [["Dining", -10000]]), "Alex is $100 under the usual pace. Dining is doing the heavy lifting.");
  assert.equal(text(30000, 30000), "Alex is right on the usual pace.");
  assert.equal(text(30000, null), "Alex has spent $300 so far in December.");
  assert.equal(text(20000, 30000, [["Dining", -10000]], past), "Alex finished November $100 under the usual. Dining did the heavy lifting.");
  assert.equal(text(30000, 30000, [], past), "November came in right on Alex's usual.");
  assert.equal(text(30000, null, [], past), "Alex spent $300 in November.");
});

test("a category takes the verb it would in speech", () => {
  const behind = (category: string) => story(month(400000, 500000, [[category, -100000]])).text.split(". ")[1];
  for (const one of ["Dining", "Gas", "Fitness", "Business", "Car loan", "Childcare"]) assert.equal(behind(one), `${one} is doing the heavy lifting.`);
  for (const many of ["Groceries", "Subscriptions", "Utilities", "Taxes", "Gifts & donations"]) assert.equal(behind(many), `${many} are doing the heavy lifting.`);
  // These two name no thing, so they get one.
  assert.equal(behind("Other"), "Other spending is doing the heavy lifting.");
  assert.equal(behind("Uncategorised"), "Uncategorised spending is doing the heavy lifting.");
});

test("the chips: the four that moved most, with the sign and the words", () => {
  const { chips } = story(month(459200, 487200, [["Gas", 99], ...CHANGES, ["Phone", 100], ["Internet", -50]]));
  assert.deepEqual(chips, [
    { category: "Groceries", amount: "−$289", words: "Groceries, $289 less than usual", over: false },
    { category: "Shopping", amount: "−$134", words: "Shopping, $134 less than usual", over: false },
    { category: "Other", amount: "+$89", words: "Other, $89 more than usual", over: true },
    { category: "Dining", amount: "+$86", words: "Dining, $86 more than usual", over: true },
  ]);
  // A dollar is enough to be one; a cent less is not.
  assert.deepEqual(story(month(459200, 487200, [["Gas", 99], ["Phone", 100], ["Internet", -99]])).chips.map((c) => c.category), ["Phone"]);
});

test("the same month always tells the same story, and is left as it was", () => {
  const input = month(459200, 487200, CHANGES);
  const before = structuredClone(input);
  assert.deepEqual(story(input), story(structuredClone(input)));
  assert.deepEqual(input, before);
  // A category is whatever the bank or a person called it: it is text, and stays the text it was.
  assert.equal(story(month(400000, 500000, [["<b>50% off</b>", -100000]])).text, "You're $1,000 under your usual pace. <b>50% off</b> is doing the heavy lifting.");
});
