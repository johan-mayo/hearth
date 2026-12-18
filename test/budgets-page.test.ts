// The Budgets tab, used in a browser the way a person does: what it says of each budget, the dialog its buttons open, what
// has no budget yet, one person's view, a month that is over, and a phone. A made-up household.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { budgetSuggestions, listBudgets, setBudget } from "../src/budgets.ts";
import { openDb } from "../src/db.ts";
import { addAccount, addPerson, setBalance } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { addMonths } from "../src/spending.ts";
import { money } from "../web/src/format.ts";
import { noBrowser, withApp } from "./helpers/hands.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-budgeting-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const MONTH = today().slice(0, 7), LAST = addMonths(MONTH, -1);
let n = 0;

/** Four months of spending. Dining is over its budget, Groceries well under, Phone is a bill, and Shopping has no budget. */
function household(budgets: [string, number][] = [["Dining", 10000], ["Groceries", 60000], ["Phone", 10000]]) {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const joint = addAccount(db, { name: "Example Credit Union", type: "checking" });
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)");
  let key = 0;
  const spend = (day: string, cents: number, name: string, category: string) => void add.run(joint, day, -cents, name, category, `k${key++}`);
  for (let ago = 4; ago >= 1; ago--) {
    const month = addMonths(MONTH, -ago);
    setBalance(db, { account: "Example Credit Union", balanceCents: 100000, asOf: `${month}-01` });
    spend(`${month}-01`, 9000, "Demo Mobile", "Phone");
    for (const [i, day] of ["04", "09", "17", "23"].entries()) {
      spend(`${month}-${day}`, (ago === 2 ? 4000 : 1500) + i * 210 + ago * 35, "Sample Bistro", "Dining");
      spend(`${month}-${day}`, 7000 + i * 330 - ago * 120, "Demo Grocer", "Groceries");
      if (i % 2) spend(`${month}-${day}`, 2500 + i * 400 + ago * 90, "Demo Books", "Shopping");
    }
  }
  setBalance(db, { account: "Example Credit Union", balanceCents: 100000, asOf: today() });
  spend(`${MONTH}-01`, 9000, "Demo Mobile", "Phone");
  spend(`${MONTH}-01`, 14000, "Sample Bistro", "Dining");
  spend(`${MONTH}-01`, 8200, "Demo Grocer", "Groceries");
  spend(`${MONTH}-01`, 1900, "Demo Books", "Shopping");
  for (const [category, cents] of budgets) setBudget(db, category, cents);
  const usual = budgetSuggestions(db, MONTH).find((s) => s.category === "Shopping")!.monthly_cents;
  db.close();
  return { path, usual };
}
const ROW = ".budget-row";

test("Budgets is a tab of its own, with how each stands, what comes next, and how it did in the months before", { skip: noBrowser }, async () => {
  const { path, usual } = household();
  await withApp(path, "#overview", "nav.tabs", async ({ p, text, all, press }) => {
    await press("body", "Budgets");
    await p.until(`location.hash.startsWith('#budgets') && !!document.querySelector('${ROW}')`, "the page");
    assert.match(await text("nav.tabs [aria-current=page]"), /Budgets/);
    assert.equal(await text("main h1"), "Budgets");

    const rows = await all(ROW);
    assert.deepEqual(rows.map((r) => r.match(/^[A-Z][a-z]+/)![0]), ["Dining", "Phone", "Groceries"], "over, then close, then the rest");
    assert.match(rows[0]!, /^Dining\$140 of \$100▲ \$40 over .*Sample Bistro \$140 makes up all of it\./);
    assert.match(rows[1]!, /^Phone\$90 of \$100\$10 left Nothing more is expected this month\./);
    assert.match(rows[2]!, /^Groceries\$82 of \$600\$518 left /);
    assert.match(await text(".budget-sum"), /\$312 of \$800.*1 of 3$/);
    // Each has its own months before, against the budget as it is now; a bill has no pace to keep to.
    assert.deepEqual(await p.run("[...document.querySelectorAll('.past')].map((x) => x.querySelector('small').textContent)"), ["1 of 4 over", "0 of 4 over", "0 of 4 over"]);
    assert.match(await p.run<string>("document.querySelector('.past').getAttribute('aria-label')"), /^Over in 1 of the 4 months before: [A-Z][a-z]+ \$\d+, /);
    assert.deepEqual(await p.run("[...document.querySelectorAll('.budget-row .track')].map((x) => !!x.querySelector('u'))"), [true, false, true]);

    assert.match(await text(".no-budget"), new RegExp(`^Shoppingusually about \\${money(usual)}, \\$19 so farSet one`));
    // The charges behind one are a press away, in the month and category asked about.
    assert.equal(await p.run("document.querySelector('.budget-row a').getAttribute('href')"), `#transactions/${MONTH}?category=Dining`);
  });
});

test("Edit opens the dialog at that budget, Set one at that category, and what is saved is on the page", { skip: noBrowser }, async () => {
  const { path } = household();
  await withApp(path, "#budgets", ROW, async ({ p, press, type, key, text, says, gone, focused, stored }) => {
    const at = () => p.run<string | null>("document.activeElement.dataset.category ?? null");
    await press(".budget-rows", "Edit the Groceries budget");
    await p.until("document.activeElement.dataset.category === 'Groceries'", "the field");
    await type("dialog input[data-category=Groceries]", "90");
    await press("dialog", "Save");
    await says(".budget-rows", "$82 of $90");
    if (await p.run("!!document.querySelector('dialog')")) { await key("Escape"); await gone("dialog"); }
    assert.equal(stored((db) => listBudgets(db).find((b) => b.category === "Groceries")!.monthly_cents), 9000);

    await press(".no-budget", "Set one for Shopping");
    await p.until("document.activeElement.dataset.category === 'Shopping'", "the field");
    assert.equal(await at(), "Shopping");
    // Looking, and leaving again, saves nothing, and the keyboard is back where it was.
    await key("Escape");
    await gone("dialog");
    assert.match(await focused(), /^Set one for Shopping/);
    assert.equal(stored((db) => listBudgets(db).length), 3);
    await press(".no-budget", "Set one for Shopping");
    await p.until("document.activeElement.dataset.category === 'Shopping'", "the field");
    await type("dialog input[data-category=Shopping]", "75");
    await press("dialog", "Save");
    await says(".budget-rows", "$19 of $75");
    assert.equal(stored((db) => listBudgets(db).length), 4);
    assert.doesNotMatch(await text("main"), /No budget yet/);
  });
});

test("Undo takes back what was saved, and leaves alone a budget that has been changed again since", { skip: noBrowser }, async () => {
  const { path } = household();
  await withApp(path, "#budgets", ROW, async ({ p, press, type, says, gone, stored }) => {
    const amounts = () => stored((db) => Object.fromEntries(listBudgets(db).map((b) => [b.category, b.monthly_cents])));
    const save = async (typed: Record<string, string>) => {
      await press(".budget-rows", "Edit the Groceries budget");
      await p.until("document.activeElement.dataset.category === 'Groceries'", "the field");
      for (const [category, dollars] of Object.entries(typed)) await type(`dialog input[data-category=${category}]`, dollars);
      await press("dialog", "Save");
      await gone("dialog");
    };
    const start = amounts();
    await save({ Groceries: "90", Shopping: "75" });
    await says(".toast", "2 budgets saved");
    assert.deepEqual(amounts(), { ...start, Groceries: 9000, Shopping: 7500 });
    await press(".toast", "Undo");
    await says(".toast", "Undone: Groceries is back to $600 a month, Shopping has no budget.");
    assert.deepEqual(amounts(), start);

    // Groceries is changed on another device before this page undoes: that stays, and the rest goes back.
    await save({ Groceries: "90", Shopping: "75" });
    await says(".toast", "2 budgets saved");
    const db = openDb(path);
    setBudget(db, "Groceries", 12300);
    db.close();
    await press(".toast", "Undo");
    await says(".toast", "That wasn't all undone. Groceries: That can't be undone any more.");
    assert.deepEqual(amounts(), { ...start, Groceries: 12300 });
  });
});

test("with no budgets it offers to set one, and one person's view says whose they are", { skip: noBrowser }, async () => {
  await withApp(household([]).path, "#budgets", "main h1", async ({ text, says, p }) => {
    await says("main", "No budgets yet.");
    assert.match(await text("main header"), /Set a budget/);
    assert.equal(await p.run("document.querySelector('.budget-sum')"), null);
  });
  await withApp(household().path, "#budgets?who=Alex", "main h1", async ({ p, text, has, says }) => {
    await says("main", "Together");
    assert.equal(await p.run(`document.querySelector('${ROW}')`), null);
    assert.equal(await has("main", "New budget"), false);
    // Said wherever one person's view is on show, and of the switch itself: it is a view, and keeps nothing from anyone.
    const said = "The person switch changes what is shown. It isn't a permission: everyone who can open Hearth can see and change everything.";
    assert.ok((await text(".viewing")).endsWith(said));
    assert.deepEqual(await p.run("(() => { const w = document.querySelector('.who'); return [w.title, w.getAttribute('aria-description')]; })()"), [said, said]);
    assert.doesNotMatch(await text("main"), /\$140/);
  });
});

test("a month that is over is measured whole: nothing is left to spend and there is no day to keep up with", { skip: noBrowser }, async () => {
  await withApp(household().path, `#budgets/${LAST}`, ROW, async ({ p, text }) => {
    assert.match(await text("main header"), /measured against the budgets as they are now/);
    assert.doesNotMatch(await text("main .budget-page"), / left|a day|to go|so far/);
    assert.match(await text("main .budget-page"), / under /);
    assert.equal(await p.run("document.querySelector('main .track u')"), null);
  });
});

test("on a phone all of it fits, and every tab is there", { skip: noBrowser }, async () => {
  await withApp(household().path, "#budgets", ROW, async ({ p, fits, all }) => {
    assert.ok(await fits("main"));
    assert.deepEqual((await all(".dock-tabs a .tab-label")), ["Overview", "Spending", "Budgets", "Investing", "Income", "Accounts"]);
    assert.ok(await p.run("[...document.querySelectorAll('.dock-tabs a')].every((a) => { const r = a.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.height >= 44 && r.width >= 44; })"));
  }, 390);
});
