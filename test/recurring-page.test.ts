// The Recurring list on the Spending page, over the charges when those are narrowed to what recurs, used in a browser the
// way a person does: what is suggested, adding and changing items, the way back from each, and a phone and a keyboard.
// The demo household only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb, openReadOnly } from "../src/db.ts";
import { addAccount, addPerson } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { addDays, recurringList } from "../src/recurring.ts";
import { money } from "../web/src/format.ts";
import { type Page, findChromium, openPage } from "./helpers/browser.ts";
import { seedDemo } from "./helpers/demo.ts";
import { everything } from "./helpers/older.ts";
import { openSite } from "./helpers/site.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-recurring-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const chromium = findChromium();
const skip = chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)";
const NOTE = ".recurring .settled";

/** Opens Spending on a database of the test's own, and hands over the ways a person has of using it. */
async function onSpending(path: string, use: (app: ReturnType<typeof handles>) => Promise<void>, width = 1280) {
  let site: Awaited<ReturnType<typeof openSite>> | undefined;
  let page: Page | undefined;
  try {
    site = await openSite(path, process.env.HEARTH_TEST_WEB, true);
    page = await openPage(chromium!);
    await page.cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 700 });
    await page.cdp("Page.navigate", { url: `${site.url}/#spending?show=recurring` });
    await page.until("!!document.querySelector('.recurring .home-link')", "the list");
    await use(handles(page, path, site.url));
  } finally {
    await page?.close();
    await site?.close();
  }
}

function handles(p: Page, path: string, url: string) {
  // By its whole text, what is only read aloud included: "Confirm: Samplecast Streaming".
  const button = (within: string, name: string) => `[...document.querySelectorAll(${JSON.stringify(within)})].flatMap((x) => [...x.querySelectorAll('button')]).find((b) => b.textContent.trim().startsWith(${JSON.stringify(name)}))`;
  const press = async (within: string, name: string) => {
    await p.until(`!!${button(within, name)} && !${button(within, name)}.disabled`, `a button ${name}`);
    const at = await p.run<{ x: number; y: number }>(`(() => { const b = ${button(within, name)}; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await p.cdp("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  };
  const fill = (label: string, value: string) => p.run(`(() => {
    const el = [...document.querySelectorAll('dialog .field')].find((f) => f.querySelector('span').textContent === ${JSON.stringify(label)}).querySelector('input, select');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  })()`);
  const key = async (name: string, code: number, text?: string) => { await p.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, ...(text && { text }) }); await p.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code }); };
  const read = <T>(look: (db: ReturnType<typeof openReadOnly>) => T) => { const db = openReadOnly(path); try { return look(db); } finally { db.close(); } };
  return {
    p, url, press, fill, button,
    tab: () => key("Tab", 9), enter: () => key("Enter", 13, "\r"), escape: () => key("Escape", 27),
    /** What came of the last press is said before the list has been read again: wait for the list too before reading it, or pressing what is in it. */
    said: (text: string) => p.until(`(document.querySelector('${NOTE}')?.textContent ?? '').includes(${JSON.stringify(text)})`, `"${text}"`),
    /** The names in one section of the tile, in order. */
    rows: (kind: "bill" | "subscription") => p.run<string[]>(`[...document.querySelectorAll('#renewals-${kind} .rows > button')].map((b) => [...b.querySelector('span').childNodes].find((x) => x.nodeType === 3).textContent)`),
    has: (kind: "bill" | "subscription", name: string, there = true) => p.until(`${there ? "" : "!"}[...document.querySelectorAll('#renewals-${kind} .rows > button')].some((b) => b.textContent.startsWith(${JSON.stringify(name)}))`, `${name} ${there ? "in" : "out of"} ${kind}s`),
    text: (of: string) => p.run<string>(`(${of})?.textContent ?? ''`),
    until: p.until,
    closed: () => p.until("!document.querySelector('dialog')", "the dialog to close"),
    list: (who?: string) => read((db) => recurringList(db, today(), who)),
    stored: () => read((db) => everything(db)),
    focused: () => p.run<string>("document.activeElement.textContent"),
  };
}
const demo = () => seedDemo(after, `${today().slice(0, 7)}-14`);

test("the Recurring tile: suggestions are confirmed and turned down with a way back, and both sections add up", { skip }, () =>
  onSpending(demo(), async (app) => {
    const { p, press, said, has, list, stored, text } = app;
    const start = stored();
    // First opened: what Hearth thinks, nothing on the list, and nothing saved by looking.
    assert.match(await text("document.querySelector('.recurring')"), /Hearth thinks these renew.*Confirm the ones that are right/);
    // Under it are the charges themselves: only those that recur, whether or not anyone has confirmed them.
    const charged = "[...document.querySelectorAll('.ledger button.txn')].map((b) => b.textContent).join(' | ')";
    assert.match(await p.run<string>(charged), /Sample Court Apartments.*Bill/);
    assert.doesNotMatch(await p.run<string>(charged), /Sample Bistro|Demo Grocer/);
    await press(".renewal-asks", "Show all");

    await press(".renewal-asks", "Confirm: Samplecast Streaming");
    await said("Samplecast Streaming is on the list, under Subscriptions.");
    await has("subscription", "Samplecast Streaming");
    await press(NOTE, "Undo");
    await said("Undone.");
    await app.until("!document.querySelector('.renewal-sections')", "the list to be empty again");
    assert.deepEqual(stored(), start);

    await press(".renewal-asks", "Not recurring: Demokey Passwords");
    await said("won't be suggested again");
    await app.until(`!${app.button(".renewal-asks", "Confirm: Demokey")}`, "it to go");
    assert.deepEqual([list().suggestions.some((s) => s.name === "Demokey Passwords"), list().subscription.items], [false, []]);
    // Nor is it still to come, further down.
    await app.until("!(document.querySelector('.to-come')?.textContent ?? '').includes('Demokey')", "it to leave what is to come too");
    await press(NOTE, "Undo");
    await app.until(`!!${app.button(".renewal-asks", "Confirm: Demokey")}`, "it to be back");
    assert.deepEqual(stored(), start);

    for (const name of ["Sample Court Apartments", "Samplecast Streaming", "Placeholder Auto Insurance"]) { await press(".renewal-asks", `Confirm: ${name}`); await said(`${name} is on the list`); }
    await has("bill", "Placeholder Auto Insurance");
    const now = list();
    assert.deepEqual([(await app.rows("bill")).sort(), await app.rows("subscription")], [["Placeholder Auto Insurance", "Sample Court Apartments"], ["Samplecast Streaming"]]);
    const tile = await text("document.querySelector('.recurring')");
    assert.ok(tile.includes(`Per month${money(now.totals.monthly_cents)}`) && tile.includes(`Per year${money(now.totals.yearly_cents)}`), tile);
    for (const [title, part] of [["Bills", now.bill], ["Subscriptions", now.subscription]] as const) assert.ok(tile.includes(`${title} ${money(part.monthly_cents)} a month`), title);
    // Nothing but the list itself was written.
    const all = stored();
    assert.deepEqual({ ...all, recurring_items: [], recurring_undos: [] }, start);
    // With the list opened up again, the card beside it goes by what was confirmed, and leads back here.
    await press(".ledger-sum", "Show everything");
    await p.until("!document.querySelector('.recurring') && !!document.querySelector('.recurring-card')", "the card");
    assert.ok((await text("document.querySelector('.recurring-card')")).startsWith(`Recurring3 items${money(now.totals.monthly_cents)}a month`));
    await press(".recurring-card", "Narrow the list to these");
    await p.until("!!document.querySelector('.recurring .renewal-sections')", "the list of them again");
  }));

test("an item is added, changed, moved, given an owner, paused, cancelled and removed from its form, and each can be gone back on", { skip }, () =>
  onSpending(demo(), async (app) => {
    const { press, fill, said, has, list, closed, p } = app;
    const item = (name: string) => [...list().bill.items, ...list().subscription.items].find((i) => i.name.startsWith(name));
    const open = async (name: string, within = ".renewal-sections") => { await press(within, name); await p.until("!!document.querySelector('dialog .renewal-does')", "the form"); };
    const next = addDays(today(), 90);

    await press(".recurring", "Add recurring item");
    await fill("Name", "Sampleview Home");
    await fill("Amount", "a lot");
    await press("dialog", "Add");
    await p.until("document.querySelector('dialog .form-error')?.textContent.includes(\"isn't a number\")", "the refusal");
    await fill("Amount", "$1,200.00");
    await fill("Charged", "yearly");
    await fill("Next charge", next);
    await fill("Category", "Insurance");
    await press("dialog", "Add");
    await closed();
    await said("Sampleview Home is on the list, under Bills.");
    await has("bill", "Sampleview Home");
    const added = item("Sampleview Home")!;
    assert.deepEqual([added.amount_cents, added.cadence, added.next_charge_on, added.owner, added.origin], [120000, "yearly", next, null, "manual"]);
    assert.match(await app.text("document.querySelector('#renewals-bill')"), /\$1,200a year, about \$100 a month/);

    // Only what was changed is sent, and Undo puts back just that.
    await open("Sampleview Home");
    await fill("Amount", "1260");
    await fill("Whose is it", "Sam");
    assert.equal(await p.run(`${app.button("dialog", "Pause")}.disabled`), true);
    await press("dialog", "Save");
    await closed();
    await said("Sampleview Home is changed.");
    assert.deepEqual([item("Sampleview Home")!.amount_cents, item("Sampleview Home")!.owner, item("Sampleview Home")!.owner_set], [126000, "Sam", true]);
    await press(NOTE, "Undo");
    await said("Undone.");
    assert.deepEqual(item("Sampleview Home"), added);

    // Each button of the form, what it makes of the item, and Undo.
    for (const [name, says, status, section] of [["Move to Subscriptions", "under Subscriptions now", "active", "subscription"], ["Pause", "is paused", "paused", "bill"], ["Mark as cancelled", "marked as cancelled", "cancelled", "bill"]] as const) {
      await open("Sampleview Home");
      await press("dialog", name);
      await closed();
      await said(says);
      assert.deepEqual([item("Sampleview Home")!.status, item("Sampleview Home")!.section], [status, section], name);
      assert.equal(list().totals.monthly_cents, status === "active" ? 10000 : 0);
      if (status !== "active") await p.until("document.querySelector('.renewals summary')?.textContent.startsWith('1 ')", "it to be folded away");
      await press(NOTE, "Undo");
      await said("Undone.");
      assert.deepEqual(item("Sampleview Home"), added, name);
      await has("bill", "Sampleview Home");
    }

    // One that was found is turned down, and can come back; one added by hand is deleted, so that is asked first.
    await press(".renewal-asks", "Show all");
    await press(".renewal-asks", "Confirm: Sample Court");
    await has("bill", "Sample Court");
    await open("Sample Court");
    assert.match(await app.text("document.querySelector('dialog .sheet-note')"), /Last charged \$2,850\.00 on .* See these charges/);
    assert.match(await p.run<string>("document.querySelector('dialog .sheet-note a').getAttribute('href')"), /^#transactions\/\d{4}-\d{2}\?.*sample/);
    await press("dialog", "Remove");
    await closed();
    await said("off the list");
    assert.equal(item("Sample Court"), undefined);
    await press(NOTE, "Undo");
    await has("bill", "Sample Court");
    await open("Sampleview Home");
    await press("dialog", "Remove");
    await p.until("!!document.querySelector('dialog[role=alertdialog]')", "the question");
    await press("dialog[role=alertdialog]", "Keep it");
    assert.ok(item("Sampleview Home"));
    await press("dialog", "Remove");
    await press("dialog[role=alertdialog]", "Remove it");
    await closed();
    await has("bill", "Sampleview Home", false);
    assert.equal(list().bill.items.length, 1);
  }));

test("a new price and a subscription that may be forgotten are asked about on their lines, and nothing changes until it is answered", { skip }, () => {
  const path = demo();
  const db = openDb(path);
  const month = today().slice(0, 7);
  // This month's is dearer than the ones before.
  db.prepare("UPDATE transactions SET posted_on = ?, amount_cents = -2699 WHERE description LIKE 'Samplecast%' AND posted_on LIKE ?").run(today(), `${month}%`);
  db.close();
  return onSpending(path, async ({ p, press, said, has, list, text, focused, closed }) => {
    const samplecast = () => list().subscription.items.find((i) => i.name === "Samplecast Streaming")!;
    await press(".renewal-asks", "Show all");
    for (const name of ["Samplecast Streaming", "Sample Gym"]) { await press(".renewal-asks", `Confirm: ${name}`); await has("subscription", name); }
    const notes = "[...document.querySelectorAll('.renewal-note')].map((x) => x.querySelector('p').textContent).join(' | ')";
    await p.until("document.querySelectorAll('.renewal-note').length === 3", "the questions");
    const asked = await p.run<string>(notes);
    assert.match(asked, /Price went up: was \$23, now \$26\.99/);
    assert.match(asked, /Still using this\? Charging for \d months\./);
    assert.deepEqual([samplecast().amount_cents, samplecast().price!.now_cents], [2300, 2699]);

    // The queue at the top of the page asks about the price too, and not about the other two.
    assert.match(await text("document.querySelector('.look')"), /Samplecast StreamingPrice went up/);
    assert.doesNotMatch(await text("document.querySelector('.look')"), /Sample Gym|Still using/);

    await press(".recurring", "Keep old price: Samplecast");
    await said("Samplecast Streaming stays at $23.");
    await p.until("!document.querySelector('.look').textContent.includes('Samplecast')", "it to leave the queue too");
    await press(NOTE, "Undo");
    await said("Undone.");
    await press(".recurring", "Accept new price: Samplecast");
    await said("Samplecast Streaming is $26.99 from now on.");
    assert.equal(samplecast().amount_cents, 2699);
    await press(NOTE, "Undo");
    await said("Undone.");
    assert.equal(samplecast().amount_cents, 2300);
    // It is as it was before either press, so everything that was asked is asked again.
    await p.until(`${notes} === ${JSON.stringify(asked)}`, "the same questions as at first");

    await press(".recurring", "Still using it: Sample Gym");
    await said("won't ask about Sample Gym again");
    const gym = "[...document.querySelectorAll('.renewal-note button')].some((b) => b.textContent === 'Still using it: Sample Gym')";
    await p.until(`!${gym}`, "the question to go");
    await press(NOTE, "Undo");
    await p.until(gym, "the question to be back");
    // Cancel only opens the item's own form, with the keyboard on the button that does it.
    await press(".recurring", "Cancel: Sample Gym");
    await p.until("!!document.querySelector('dialog .renewal-does')", "the form");
    assert.equal(await focused(), "Mark as cancelled");
    assert.ok(list().subscription.items.every((i) => i.status === "active"));
    await press("dialog", "Mark as cancelled");
    await closed();
    await said("Sample Gym is marked as cancelled");
  });
});

test("one person's view has what is theirs and what is joint, and says so", { skip }, () =>
  onSpending(demo(), async ({ p, url, press, has, rows, list, text }) => {
    await press(".renewal-asks", "Show all");
    for (const name of ["Sample Court", "The Daily Placeholder"]) { await press(".renewal-asks", `Confirm: ${name}`); await has(name === "Sample Court" ? "bill" : "subscription", name); }
    for (const who of ["Alex", "Sam"]) {
      await p.cdp("Page.navigate", { url: `${url}/#spending?who=${who}&show=recurring` });
      await p.until(`document.querySelector('.recurring')?.textContent.includes("${who}'s own items and the joint ones.")`, `${who}'s list`);
      const mine = list(who);
      assert.deepEqual([await rows("bill"), await rows("subscription")], [mine.bill.items.map((i) => i.name), mine.subscription.items.map((i) => i.name)], who);
      assert.ok((await text("document.querySelector('.recurring')")).includes(`Per month${money(mine.totals.monthly_cents)}`), who);
    }
    assert.notDeepEqual(list("Alex").subscription.items, list("Sam").subscription.items);
  }));

test("with nothing to suggest the tile says when there will be, and an item can be added all the same", { skip }, () => {
  const path = join(dir, "bare.db");
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  const card = addAccount(db, { name: "Card", type: "credit_card", owner: "Alex" });
  db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (?, ?, -1500, 'Sample Bistro', 'k1')").run(card, today());
  db.close();
  return onSpending(path, async ({ p, text, press, fill, closed, said, has, list }) => {
    assert.match(await text("document.querySelector('.recurring')"), /Nothing on the list yet\. Hearth suggests a bill or subscription once it has been charged a few months running, or twice, a year apart\. You can also add one by hand\./);
    await press(".recurring", "Add recurring item");
    // In a household of one it goes without saying whose it is.
    assert.equal(await p.run("[...document.querySelectorAll('dialog .field > span')].some((s) => s.textContent === 'Whose is it')"), false);
    await fill("Name", "Pixelbox Gym");
    await fill("Amount", "45");
    await press("dialog", "Add");
    await closed();
    await said("Pixelbox Gym is on the list, under Subscriptions.");
    assert.equal(list().subscription.items[0]!.next_charge_on, null);
    await has("subscription", "Pixelbox Gym");
    assert.match(await text("document.querySelector('.recurring')"), /Pixelbox Gym no date yet/);
  });
});

test("on a phone nothing is wider than the screen, and the whole of it can be done from the keyboard", { skip }, () =>
  onSpending(demo(), async (app) => {
    const { p, press, said, has, tab, enter, escape, focused, list, closed, fill } = app;
    const fits = async (what: string) => assert.ok(await p.run("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.recurring, .recurring *, dialog, dialog *')].every((x) => !x.checkVisibility() || x.closest('.sr') || x.getBoundingClientRect().right <= innerWidth + 0.5)"), what);
    await fits("suggestions");
    await p.run(`${app.button(".renewal-asks", "Confirm")}.focus()`);
    const name = (await focused()).replace("Confirm: ", "");
    await enter();
    await said(`${name} is on the list`);
    // The keyboard is on what was said, with Undo the next stop.
    await p.until(`document.activeElement.textContent.startsWith(${JSON.stringify(`${name} is on the list`)})`, "the keyboard to be on what was said");
    await p.until("!!document.querySelector('.renewal-sections')", "the list with it");
    await tab();
    assert.equal(await focused(), "Undo");
    await enter();
    await said("Undone.");
    assert.deepEqual(list().bill.items.concat(list().subscription.items), []);
    // The item is still over the suggestions until the list has been read again, and they move up when it goes.
    await p.until("!document.querySelector('.renewal-sections')", "the list to be empty again");

    await press(".renewal-asks", "Show all");
    await press(".renewal-asks", "Confirm: Sample Court");
    await has("bill", "Sample Court");
    await fits("the list");
    // Opened with Enter and left with Escape, the form gives the keyboard back to the line it was opened from.
    await p.run("document.querySelector('#renewals-bill .rows > button').focus()");
    await enter();
    await p.until("!!document.querySelector('dialog .renewal-does')", "the form");
    await fits("the form");
    await escape();
    await closed();
    assert.ok((await focused()).startsWith("Sample Court Apartments"));
    // Return in a field saves, as in any form.
    await enter();
    await p.until("!!document.querySelector('dialog .renewal-does')", "the form");
    await fill("Amount", "2900");
    await p.run("[...document.querySelectorAll('dialog input')][1].focus()");
    await enter();
    await closed();
    await said("Sample Court Apartments is changed.");
    assert.equal(list().bill.items[0]!.amount_cents, 290000);
  }, 360));
