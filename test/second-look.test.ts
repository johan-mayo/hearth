// "Worth a second look" and the list under it on Spending, used in a browser the way a person does: one thing at a time
// with its evidence, each answer and the way back from it, the same answers on the Overview, and every way to narrow the list.
// A made-up household.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { addAccount, addPerson, setBalance } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { addMonths } from "../src/spending.ts";
import { noBrowser, withApp } from "./helpers/hands.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-look-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const MONTH = today().slice(0, 7), LAST = addMonths(MONTH, -1);
let n = 0;

/** Alex and Sam. Two charges well over their usual (the bistro's the dearer), two deposits from payers nobody has seen, and a few ordinary charges. */
function household({ odd = true, deposits = true } = {}) {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const joint = addAccount(db, { name: "Example Credit Union", type: "checking" });
  const card = addAccount(db, { name: "Alex Card", type: "credit_card", owner: "Alex" });
  for (const account of ["Example Credit Union", "Alex Card"]) for (const asOf of [`${LAST}-01`, today()]) setBalance(db, { account, balanceCents: 100000, asOf });
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)");
  let key = 0;
  const post = (day: string, cents: number, name: string, category: string | null, account = joint) => Number(add.run(account, day, cents, name, category, `k${key++}`).lastInsertRowid);
  for (const [i, day] of ["02", "05", "11", "20"].entries()) {
    post(`${LAST}-${day}`, -3000 - i * 100, "Sample Bistro", "Dining", card);
    post(`${LAST}-${day}`, -4000 + i * 150, "Demo Grocer", "Groceries");
  }
  post(`${LAST}-03`, 250000, "Acme Payroll", "Income");
  const bistro = post(`${MONTH}-01`, odd ? -9600 : -3100, "Sample Bistro", "Dining", card);
  const grocer = post(`${MONTH}-01`, odd ? -8800 : -4100, "Demo Grocer", "Groceries");
  post(`${MONTH}-01`, -1250, "Demo Books", "Shopping");
  if (deposits) { post(`${MONTH}-01`, 180000, "Northwind Studio", null); post(`${MONTH}-01`, 64000, "Acme Tutoring", null); }
  db.close();
  return { path, bistro, grocer };
}
const QUEUE = ".look-queue ol button";
const OPEN = "#look-title";

test("one thing is open at a time, with what it was judged by beside the buttons, and an answer opens the next", { skip: noBrowser }, async () => {
  const { path, bistro } = household();
  await withApp(path, "#spending", OPEN, async ({ p, text, all, press, says, focused, stored }) => {
    assert.deepEqual((await all(QUEUE)).map((x) => x.replace(/\$.*/, "")), ["Sample BistroMore than usual", "Demo GrocerMore than usual", "Northwind StudioNew deposit", "Acme TutoringNew deposit"]);
    assert.equal(await text(".look .count"), "4 things");
    assert.equal(await text(OPEN), "Sample Bistro$96.00");
    assert.deepEqual(await p.run("[document.querySelectorAll('.look-open').length, document.querySelectorAll('.look-queue [aria-current=true]').length]"), [1, 1]);
    // The evidence: each earlier visit, the usual and this one, drawn, and said in words.
    assert.equal(await p.run("document.querySelectorAll('.evidence-dot:not(.now)').length"), 4);
    assert.equal(await p.run("document.querySelector('.evidence').getAttribute('aria-label')"), "4 earlier charges, usually about $32. This one is $96.00.");
    const [chart, answers] = await p.run<[number, number]>("['.evidence', '.answers'].map((x) => document.querySelector(x).getBoundingClientRect().bottom)");
    assert.ok(chart < answers && answers < 900, "the chart and the buttons are on one screen");

    await press(".look-open", "Looks right: Sample Bistro");
    await says(".look .settled", "Sample Bistro on");
    await says(OPEN, "Demo Grocer");
    assert.match(await focused(), /^Sample Bistro on .* is marked as fine\./);
    assert.equal(await text(".look .count"), "3 things");
    assert.deepEqual(stored((db) => db.prepare("SELECT transaction_id FROM charge_acks").all().map((r) => r.transaction_id)), [bistro]);

    await press(".look .settled", "Undo");
    await says(".look .settled", "is flagged again");
    await says(".look .count", "4 things");
    assert.equal(stored((db) => db.prepare("SELECT count(*) AS n FROM charge_acks").get()!.n), 0);

    // It can be gone back on later as well, from among those already checked.
    await press(".look-open", "Looks right: Sample Bistro");
    await says(".look details summary", "Already checked (1)");
    await p.run("document.querySelector('.look details').open = true");
    assert.match(await text(".look .checked"), /^Sample Bistro · \$96\.00.*usually about \$32 · Marked as fine/);
    await press(".look .checked", "Undo");
    await says(".look .count", "4");
  });
});

test("another can be picked, and Later puts one at the end of the line without saving anything", { skip: noBrowser }, async () => {
  const { path } = household();
  await withApp(path, "#spending", OPEN, async ({ p, text, all, press, says, key, onto, focused, stored }) => {
    const before = stored((db) => ["charge_acks", "income_overrides", "recurring_overrides"].map((t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get()!.n));
    await press(".look-queue", "Northwind Studio");
    await says(OPEN, "Northwind Studio");
    assert.match(await text(".look-crumb"), /New deposit3 of 4/);
    assert.match(await text(".look-why"), /What kind of money is it\?Hearth guessed/);
    await p.until("document.activeElement.id === 'look-title'", "the keyboard to be on it");

    await press(".look-queue", "Sample Bistro");
    await says(OPEN, "Sample Bistro");
    await p.until("document.activeElement.id === 'look-title'", "the keyboard to be on it"); // it goes there a frame later
    await onto(".look-open", "Later");
    await key("Enter");
    await says(OPEN, "Demo Grocer");
    await p.until("document.activeElement.id === 'look-title'", "the keyboard to follow");
    assert.match(await focused(), /^Demo Grocer/);
    assert.deepEqual((await all(QUEUE)).map((x) => x.split(/More|New/)[0]), ["Demo Grocer", "Northwind Studio", "Acme Tutoring", "Sample Bistro"]);
    assert.equal(await text(".look .count"), "4 things");
    assert.deepEqual(stored((db) => ["charge_acks", "income_overrides", "recurring_overrides"].map((t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get()!.n)), before);
  });
});

test("a new deposit is asked about here and in Needs you, and an answer given in either place is given in both", { skip: noBrowser }, async () => {
  const { path } = household();
  await withApp(path, "#overview", "#confirm-deposits", async ({ p, text, go, press, says, gone, stored }) => {
    assert.match(await text(".needs"), /2 deposits need an answer/);
    const answers = () => stored((db) => db.prepare("SELECT kind FROM income_overrides ORDER BY rowid").all().map((r) => r.kind));

    // Answered on Spending, one is left on the Overview.
    await go("#spending", OPEN);
    await press(".look-queue", "Northwind Studio");
    await says(OPEN, "Northwind Studio");
    await press(".look-open", "One-off");
    await says(".look .settled", "Northwind Studio is filed as a one-off.");
    await says(".look .count", "3");
    assert.deepEqual(answers(), ["one_off"]);
    await go("#overview", "#confirm-deposits");
    assert.match(await text(".needs"), /1 deposit needs an answer/);
    assert.doesNotMatch(await text(".needs"), /Northwind/);

    // Confirmed on the Overview, the other is off Spending too, and back there when that is undone.
    await press(".needs", "Confirm");
    await says(".needs .settled", "Confirmed 1 deposit");
    await go("#spending", OPEN);
    assert.doesNotMatch(await text(".look"), /New deposit/);
    assert.equal(await text(".look .count"), "2 things");
    assert.equal(answers().length, 2);
    await p.run("history.back()");
    await p.until("location.hash.startsWith('#overview') && !!document.querySelector('.needs')", "the Overview");
    await gone("#confirm-deposits");
  });
});

test("Fix it opens the merchant, whose new category moves the charge in the list", { skip: noBrowser }, async () => {
  const { path } = household();
  await withApp(path, "#spending", OPEN, async ({ p, text, press, type, gone, says }) => {
    await press(".look-open", "Fix it: Sample Bistro");
    await p.until("!!document.querySelector('dialog input[list]')", "the merchant");
    assert.match(await text("dialog"), /Sample Bistro/);
    await type("dialog input[list]", "Team Meals");
    await press("dialog", "Save");
    await gone("dialog");
    await says(".ledger", "Team Meals");
  });
});

test("with nothing to check it is one line, whether nothing came up or everything has been seen to", { skip: noBrowser }, async () => {
  await withApp(household({ odd: false, deposits: false }).path, "#spending", ".look", async ({ p, text }) => {
    assert.match(await text(".look"), /^Nothing to check/);
    assert.ok(await p.run<number>("document.querySelector('.look').getBoundingClientRect().height") < 110);
    assert.equal(await p.run("document.querySelector('.look button')"), null);
  });
  await withApp(household({ deposits: false }).path, "#spending", OPEN, async ({ press, says, text }) => {
    await press(".look-open", "Looks right: Sample Bistro");
    await says(OPEN, "Demo Grocer");
    await press(".look-open", "Looks right: Demo Grocer");
    await says(".look h2", "Nothing left to check");
    assert.match(await text(".look"), /Demo Grocer on .* is marked as fine.*Already checked \(2\)/);
  });
});

test("the list: narrowed by kind, category, account and name, opened up again, and a month is one press away", { skip: noBrowser }, async () => {
  await withApp(household().path, "#spending", ".ledger button.txn", async ({ p, text, all, press, type, says, gone }) => {
    const names = async () => (await all(".ledger button.txn .txn-name")).sort();
    assert.deepEqual(await names(), ["Demo Books", "Demo Grocer", "Sample Bistro"]);
    assert.equal(await text(".ledger [role=status]"), "$197 in 3 charges. ");
    // The two that are flagged say so on their lines.
    assert.equal(await p.run("document.querySelectorAll('.ledger button.txn .txn-name svg').length"), 2);

    await press(".facets", "Dining");
    await says(".ledger-sum", "$96 in 1 charge, Dining.");
    assert.deepEqual(await names(), ["Sample Bistro"]);
    assert.equal(await p.run("document.querySelectorAll('.facets [aria-pressed=true]').length"), 1);
    await press(".facets", "Dining");
    await says(".ledger [role=status]", "3 charges");

    await type(".ledger select", "Example Credit Union");
    await says(".ledger-sum", "$101 in 2 charges, Example Credit Union.");
    await type(".ledger input[type=search]", "books");
    await says(".ledger-sum", "$13 in 1 charge");
    await type(".ledger input[type=search]", "zebra");
    await says(".ledger-sum", "matches.");
    assert.deepEqual(await names(), []);
    await press(".ledger-sum", "Show everything");
    await gone(".ledger-sum");
    assert.equal((await names()).length, 3);

    // A line opens its merchant, and Escape puts the keyboard back on the line.
    await press(".ledger", "Demo Books");
    await p.until("!!document.querySelector('dialog input[type=radio]')", "the merchant");
    await p.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await gone("dialog");
    assert.match(await p.run<string>("document.activeElement.textContent"), /^Demo Books/);

    // The months are links: the one before this one opens, and is marked.
    const month = await p.run<string>("document.querySelector('.strip [aria-current=true]').getAttribute('href')");
    assert.equal(month, `#spending/${MONTH}`);
    await p.run("[...document.querySelectorAll('.strip a')].at(-2).click()");
    await p.until(`location.hash === '#spending/${LAST}' && document.querySelectorAll('.ledger button.txn').length === 8`, "last month's list");
    assert.equal(await p.run("document.querySelector('.strip [aria-current=true]').getAttribute('href')"), `#spending/${LAST}`);
  });
});

test("on a phone the queue, the months and the list all fit, and the list is narrowed from a few chips", { skip: noBrowser }, async () => {
  await withApp(household().path, "#spending", OPEN, async ({ p, press, says, fits, all }) => {
    assert.ok(await fits("main"));
    await p.until("!!document.querySelector('.quick button').checkVisibility() && !document.querySelector('#categories').checkVisibility()", "the chips");
    await press(".quick", "Dining");
    await says(".ledger-sum", "1 charge, Dining");
    await press(".quick", "All ");
    await p.until("document.querySelector('#categories').checkVisibility()", "every category");
    assert.ok(await fits("main"));
    // Everything to press is tall enough for a thumb.
    const low = await p.run<string[]>("[...document.querySelectorAll('.look button, .ledger button.txn, .quick button, .strip a')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 36).map((b) => b.textContent)");
    assert.deepEqual(low, []);
    assert.equal((await all(".dock-tabs a")).length, 6);
  }, 390);
});
