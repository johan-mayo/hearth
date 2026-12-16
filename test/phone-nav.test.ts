// The nav on a phone (web/src/phone-nav.tsx): when it folds and opens again, what its pill says, and that it never covers
// what cannot be scrolled out from under it. The reckoning is checked by itself, and the rest in a browser the size of a
// phone, scrolled as a thumb would. A made-up household.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { addAccount, addPerson, setBalance } from "../src/ledger.ts";
import { setBudget } from "../src/budgets.ts";
import { today } from "../src/money.ts";
import { addMonths } from "../src/spending.ts";
import { openAt, putAway, scrolled, tapped, type Fold } from "../web/src/fold.ts";
import { monthShort } from "../web/src/format.ts";
import { noBrowser, withApp } from "./helpers/hands.ts";

// ── When it folds ────────────────────────────────────────────────────────────

const END = 2000;
/** Scrolled through these places one after another: whether it is folded at each. */
const through = (from: Fold, ...places: number[]) => { let at = from; return places.map((y) => (at = scrolled(at, y, END)).folded); };
const reached = (from: Fold, ...places: number[]) => places.reduce((at, y) => scrolled(at, y, END), from);

test("it folds on the way down and opens on the way up, and a thumb's wobble does neither", () => {
  assert.deepEqual(through(openAt(0), 20, 39, 63, 64), [false, false, false, true]);
  assert.deepEqual(through(openAt(500), 510, 524, 525), [false, false, true]);
  const folded = reached(openAt(500), 600);
  assert.deepEqual(through(folded, 595, 588, 587), [true, true, false]);
  // It counts from where the page turned, so a little up, a little down and a little up again is nothing.
  assert.deepEqual(through(folded, 592, 600, 591, 598, 590), [true, true, true, true, true]);
  assert.deepEqual(through(openAt(500), 520, 505, 525, 510), [false, false, false, false]);
});

test("at the top and at the foot of the page it is open, and a bounce past either is no scroll", () => {
  const folded = reached(openAt(500), 900);
  assert.deepEqual(through(folded, 1970, 1977, END, END + 60, END + 20, END), [true, false, false, false, false, false]);
  assert.deepEqual(through(openAt(0), -80, -20, 0, 30), [false, false, false, false]);
  // The bounce is not counted once the page moves again.
  assert.equal(reached(openAt(0), -80, 0, 60).folded, true);
  // A page that hardly scrolls never folds it.
  assert.equal(scrolled(openAt(0), 50, 60).folded, false);
});

test("opened by a tap it stays for longer, and while the keyboard is in it it stays for good", () => {
  const folded = reached(openAt(500), 900);
  const asked = tapped(folded);
  assert.deepEqual([asked.folded, asked.held], [false, true]);
  assert.deepEqual(through(asked, 930, 980, 981), [false, false, true]);
  // Once it has been scrolled up from, it is as it always was.
  assert.equal(reached(asked, 880, 910).folded, true);
  assert.equal(scrolled(openAt(500), 900, END, true).folded, false);
  assert.equal(putAway(asked).folded, true);
  assert.equal(putAway(openAt(0)).folded, false);
});

// ── In the app ───────────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), "hearth-nav-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const MONTH = today().slice(0, 7), LAST = addMonths(MONTH, -1);
let n = 0;

/** Alex and Sam, and whoever else. One charge well over its usual; with `more`, a deposit from someone new and a price that went up as well. */
function household({ more = true, people = ["Alex", "Sam"] } = {}) {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  for (const [i, name] of people.entries()) addPerson(db, { name, birthYear: null, relationship: i ? "partner" : "self" });
  const joint = addAccount(db, { name: "Example Credit Union", type: "checking" });
  const card = addAccount(db, { name: "Alex Card", type: "credit_card", owner: "Alex" });
  for (const account of ["Example Credit Union", "Alex Card"]) for (const asOf of [`${LAST}-01`, today()]) setBalance(db, { account, balanceCents: 100000, asOf });
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)");
  let key = 0;
  const post = (day: string, cents: number, name: string, category: string | null, account = joint) => void add.run(account, day, cents, name, category, `k${key++}`);
  for (const [i, day] of ["02", "05", "11", "20"].entries()) post(`${LAST}-${day}`, -3000 - i * 100, "Sample Bistro", "Dining", card);
  post(`${LAST}-03`, 250000, "Acme Payroll", "Income");
  post(`${MONTH}-01`, -9600, "Sample Bistro", "Dining", card);
  for (const [i, name] of ["Demo Books", "Demo Grocer", "Demo Bakery", "Example Coffee", "Example Noodles", "Acme Hardware", "Sample Gym", "Example Foods"].entries()) post(`${MONTH}-01`, -1100 - i * 10, name, "Shopping");
  setBudget(db, "Dining", 20000);
  if (more) {
    post(`${MONTH}-01`, 180000, "Northwind Studio", null);
    for (const ago of [4, 3, 2, 1]) post(`${addMonths(MONTH, -ago)}-01`, -1000, "Samplecast Streaming", "Subscriptions");
    post(`${MONTH}-01`, -1299, "Samplecast Streaming", "Subscriptions");
    db.prepare("INSERT INTO recurring_items (name, merchant, section, amount_cents, cadence, status, origin) VALUES ('Samplecast Streaming', 'samplecast streaming', 'subscription', 1000, 'monthly', 'active', 'manual')").run();
  }
  db.close();
  return path;
}

type App = Parameters<Parameters<typeof withApp>[3]>[0];
const PHONE = 390;
const READY = ".dock";
/** What else there is to a phone's nav: scrolling a few pixels a frame, and which half is there to be used. */
function thumb({ p, text }: App) {
  const is = (state: "open" | "folded") => p.until(`document.documentElement.dataset.nav === '${state}'`, `the nav to be ${state}`);
  return {
    is,
    scroll: async (by: number) => {
      await p.run(`new Promise((done) => { let left = ${by}; const go = () => { const step = Math.sign(left) * Math.min(Math.abs(left), 30); scrollBy(0, step); left -= step; left ? requestAnimationFrame(go) : requestAnimationFrame(() => requestAnimationFrame(() => done(true))); }; go(); })`);
    },
    state: () => p.run<string>("document.documentElement.dataset.nav"),
    /** What is on the pill to be seen, and to be heard. */
    pill: () => p.run<string>("[...document.querySelectorAll('.dock-pill .tab-dot, .dock-pill b, .dock-whose > span:last-child')].map((x) => (x.matches('.plain') ? '•' : x.textContent)).join(' | ')"),
    heard: () => p.run<string>("(() => { const pill = document.querySelector('.dock-pill').cloneNode(true); for (const x of pill.querySelectorAll('[aria-hidden]')) x.remove(); return pill.textContent; })()"),
    badge: () => text(".dock-tabs .tab-dot"),
    settled: () => p.run("new Promise((done) => setTimeout(() => done(true), 350))"),
  };
}

test("it folds as the page is read, with the bar along the top, and both come back on the way up and at either end", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p } = app, nav = thumb(app);
    const bar = () => p.run<number>("Math.round(document.querySelector('.top').getBoundingClientRect().bottom)");
    const usable = () => p.run<boolean[]>("['.dock-full', '.dock-folded'].map((x) => { const half = document.querySelector(x); return !half.inert && half.checkVisibility({ visibilityProperty: true }); })");
    assert.equal(await nav.state(), "open");
    assert.deepEqual(await usable(), [true, false]);
    assert.ok(await bar() > 40);
    await nav.scroll(300);
    await nav.is("folded");
    await nav.settled();
    assert.deepEqual(await usable(), [false, true]);
    assert.ok(await bar() <= 0, "the bar along the top is out of the way");
    await nav.scroll(-8);
    assert.equal(await nav.state(), "folded");
    await nav.scroll(-30);
    await nav.is("open");
    await nav.settled();
    assert.ok(await bar() > 40);
    await nav.scroll(200);
    await nav.is("folded");
    await p.run("scrollTo(0, 1e6)");
    await nav.is("open");
    await nav.scroll(-300);
    await nav.scroll(100);
    await nav.is("folded");
    await p.run("scrollTo(0, 0)");
    await nav.is("open");
  }, PHONE);
});

test("a tap on the pill opens it, and the keyboard can open it, go through it, and put it away", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p, press, key, focused } = app, nav = thumb(app);
    await nav.scroll(400);
    await nav.is("folded");
    await nav.settled();
    await press(".dock-folded", "3Spending");
    await nav.is("open");
    assert.ok(await p.run("document.activeElement.matches('.dock-tabs [aria-current=page]')"));
    // A small slip does not take it away again.
    await nav.scroll(50);
    assert.equal(await nav.state(), "open");
    await nav.scroll(60);
    await nav.is("folded");
    await nav.settled();

    await p.run("document.querySelector('.dock-pill').focus()");
    await key("Enter");
    await nav.is("open");
    assert.match(await focused(), /Spending/);
    await key("Tab");
    assert.match(await focused(), /^Budgets/);
    // It does not go from under the keyboard.
    await nav.scroll(200);
    assert.equal(await nav.state(), "open");
    await key("Escape");
    await nav.is("folded");
    assert.ok(await p.run("document.activeElement.matches('.dock-pill')"));
    // Nor does the bar along the top stay hidden from it, whether the page moves to show it or not.
    await p.run("document.querySelector('.menu summary').focus()");
    await nav.settled();
    assert.ok(await p.run("document.querySelector('.menu summary').getBoundingClientRect().top >= 0"));
  }, PHONE);
});

test("the pill says the page, whose money, and the month when it is another one", { skip: noBrowser }, async () => {
  const path = household();
  await withApp(path, "#spending", "#look-title", async (app) => {
    const { p, go, press } = app, nav = thumb(app);
    assert.equal(await nav.pill(), "3 | Spending | Together");
    assert.equal(await nav.heard(), "Spending, 3 things to check. Showing Together. Open the tabs");
    await press(".dock", "Alex");
    await p.until("location.hash.includes('who=Alex') && document.querySelector('.dock-whose')?.textContent.includes('Alex')", "Alex's view");
    assert.equal(await p.run("document.querySelector('.dock [aria-pressed=true]').textContent"), "Alex");
    // The deposit was to the joint account, so it is not asked about here: the count is this view's.
    await app.says(".look .count", "2 things");
    assert.match(await nav.heard(), /^Spending, 2 things to check\. Showing Alex\./);
    await go(`#spending/${LAST}`, READY);
    await app.says(".month", monthShort(LAST));
    const year = LAST.slice(0, 4) === MONTH.slice(0, 4) ? "" : ` ${LAST.slice(0, 4)}`;
    assert.equal(await nav.pill(), `1 | Spending · ${monthShort(LAST)}${year} | Together`); // that month's own count: the payroll was new in it
    // The list of transactions is Spending's.
    await go("#transactions", ".txns");
    await app.says(".month", monthShort(MONTH));
    assert.equal(await nav.pill(), "3 | Spending | Together");
  }, PHONE);
  // With nobody to choose between nothing is said of it, and more names than sit side by side are a list.
  await withApp(household({ people: ["Alex"] }), "#spending", "#look-title", async (app) => {
    assert.equal(await thumb(app).pill(), "3 | Spending");
    assert.equal(await app.p.run("!!document.querySelector('.dock .who, .dock select')"), false);
  }, PHONE);
  await withApp(household({ people: ["Alex", "Sam", "Robin", "Jo"] }), "#spending", "#look-title", async (app) => {
    const nav = thumb(app);
    await app.type(".dock select", "Robin");
    await app.says(".dock-whose", "Robin");
    assert.equal(await nav.pill(), "1 | Spending | Robin");
  }, PHONE);
});

test("Spending carries how many things are worth a look, another page's pill only a dot, and both go once the line is clear", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const nav = thumb(app);
    // The server's count is the line's own: a charge, a deposit and a price.
    await app.says(".look .count", "3 things");
    assert.deepEqual((await app.all(".look-line li small")).sort(), ["More than usual", "New deposit", "Price went up"]);
    assert.equal(await nav.badge(), "3");
    for (const [hash, page] of [["#overview", "Overview"], ["#budgets", "Budgets"], ["#accounts", "Accounts"]] as const) {
      await app.go(hash, READY);
      assert.equal(await nav.badge(), "3", "open, Spending's tab has it on every page");
      assert.equal(await nav.pill(), `• | ${page} | Together`);
      assert.equal(await nav.heard(), `${page}, 3 things to check in Spending. Showing Together. Open the tabs`);
    }
    // It is the month's own, and prices are asked about in the current one only.
    await app.go(`#spending/${LAST}`, READY);
    await app.says(".look .count", "1 thing");
    assert.equal(await nav.badge(), "1");
  }, PHONE);
  await withApp(household({ more: false }), "#spending", "#look-title", async (app) => {
    const nav = thumb(app);
    assert.equal(await nav.badge(), "1");
    await app.press(".look-open", "Looks right");
    await app.says("#second-look", "Nothing left to check");
    await app.gone(".dock .tab-dot");
    assert.equal(await nav.pill(), "Spending | Together");
    await app.go("#overview", READY);
    assert.equal(await nav.pill(), "Overview | Together");
  }, PHONE);
});

test("at the end of every page the last of it is clear of the nav, whatever the size of the text", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p, go } = app, nav = thumb(app);
    for (const large of [false, true]) for (const width of [390, 320]) {
      await p.cdp("Emulation.setDeviceMetricsOverride", { width, height: 640, deviceScaleFactor: 1, mobile: true });
      for (const hash of ["#overview", "#spending", "#transactions", "#budgets", "#investments", "#income", "#accounts"]) {
        await go(hash, `.dock ~ main ${hash === "#spending" ? "#look-title" : "h1, .dock ~ main h2"}`);
        await p.run(`document.documentElement.style.fontSize = '${large ? "150%" : ""}'`);
        await nav.settled();
        // As far down as it goes, and then whichever half is there.
        const gaps = await p.run<number[]>(`(() => {
          scrollTo(0, 1e6);
          const last = document.querySelector('.foot-notes').getBoundingClientRect().bottom;
          return ['.dock-full', '.dock-pill'].map((x) => innerHeight - 10 - document.querySelector(x).offsetHeight - last);
        })()`);
        assert.ok(gaps.every((gap) => gap >= 8), `${hash} at ${width}px${large ? ", large text" : ""}: ${gaps}`);
      }
    }
  }, PHONE);
});

test("nothing in the nav or the bar is cut off, squeezed together or too small for a thumb", { skip: noBrowser }, async () => {
  await withApp(household({ people: ["Alex", "Samantha"] }), "#spending", "#look-title", async (app) => {
    const { p, go } = app, nav = thumb(app);
    await p.cdp("Emulation.setTouchEmulationEnabled", { enabled: true }); // a finger, and not a mouse
    for (const text of ["", "150%", "200%"]) for (const width of [390, 320]) for (const hash of ["#spending", `#accounts/${LAST}?who=Samantha`]) for (const state of ["open", "folded"] as const) {
      await p.cdp("Emulation.setDeviceMetricsOverride", { width, height: 500, deviceScaleFactor: 1, mobile: true });
      await go(hash, READY);
      await p.run(`document.documentElement.style.fontSize = '${text}'`);
      await p.run("document.querySelector('main').style.minHeight = '2000px'"); // long enough to scroll, whatever is on it
      if (state === "folded") await nav.scroll(400);
      await nav.is(state);
      await nav.settled();
      const faults = await p.run<string[]>(`(() => {
        const half = document.querySelector('${state === "open" ? ".dock-full" : ".dock-pill"}'), box = half.getBoundingClientRect(), faults = [];
        const seen = (x) => !x.closest('.sr') && x.checkVisibility({ visibilityProperty: true });
        const said = (x) => x.className + ' ' + x.textContent;
        if (document.documentElement.scrollWidth > ${width}) faults.push('the page is wide');
        if (box.left < 0 || box.right > ${width} || box.bottom > innerHeight) faults.push('the nav is past the edge');
        for (const x of half.querySelectorAll('a, button, span, b, svg')) { const b = x.getBoundingClientRect(); if (seen(x) && (b.left < box.left - .5 || b.right > box.right + .5 || b.bottom > box.bottom + .5)) faults.push(said(x) + ' is outside'); }
        const names = [...half.querySelectorAll('.tab-label')].map((x) => x.getBoundingClientRect());
        names.forEach((a, i) => names.slice(i + 1).forEach((b) => { if (a.left < b.right + 2 && b.left < a.right + 2 && a.top < b.bottom - 1 && b.top < a.bottom - 1) faults.push('two names touch'); }));
        for (const x of document.querySelectorAll('.dock button, .dock a, .top a, .top button, .top summary')) { const b = x.getBoundingClientRect(); if (seen(x) && (b.height < 40 || b.width < 40)) faults.push(said(x) + ' is small: ' + b.width + ' by ' + b.height); }
        const bar = ['.brand', '.month', '.menu'].map((x) => document.querySelector('.top ' + x).getBoundingClientRect());
        if (bar[0].right > bar[1].left || bar[1].right > bar[2].left || bar[2].right > ${width}) faults.push('the bar along the top runs together');
        return faults;
      })()`);
      assert.deepEqual(faults, [], `${hash} at ${width}px, text ${text || "as usual"}, ${state}`);
    }
    // At the usual size the six are one row, and with large text on a small phone two rows of three.
    const rows = () => p.run<number>("new Set([...document.querySelectorAll('.dock-tabs a')].map((x) => Math.round(x.getBoundingClientRect().top))).size");
    await go("#spending", READY);
    await p.run("document.documentElement.style.fontSize = ''");
    await nav.settled();
    assert.equal(await rows(), 1);
    await p.run("document.documentElement.style.fontSize = '150%'");
    await nav.settled();
    assert.equal(await rows(), 2);
  }, 320);
});

test("a message with Undo is over the nav, open or folded", { skip: noBrowser }, async () => {
  await withApp(household(), "#budgets", ".budget-row", async (app) => {
    const { p, press, type, key, gone } = app, nav = thumb(app);
    await press(".budget-rows", "Edit the Dining budget");
    await p.until("document.activeElement.dataset.category === 'Dining'", "the field");
    await type("dialog input[data-category=Dining]", "150");
    await press("dialog", "Save");
    await p.until("!!document.querySelector('dialog .notice, .toast .notice')", "the message");
    if (await p.run("!!document.querySelector('dialog')")) { await key("Escape"); await gone("dialog"); }
    await p.run("document.querySelector('main').style.minHeight = '2000px'");
    const gap = () => p.run<number>("document.querySelector(document.documentElement.dataset.nav === 'open' ? '.dock-full' : '.dock-pill').getBoundingClientRect().top - document.querySelector('.toast .notice').getBoundingClientRect().bottom");
    assert.ok(await p.run("[...document.querySelectorAll('.toast button')].some((b) => b.textContent === 'Undo')"));
    await p.run("scrollTo(0, 0)");
    await nav.is("open");
    await nav.settled();
    assert.ok(await gap() >= 6, `open: ${await gap()}`);
    const high = await p.run<number>("document.querySelector('.toast').getBoundingClientRect().bottom");
    await nav.scroll(400);
    await nav.is("folded");
    await nav.settled();
    assert.ok(await gap() >= 6, `folded: ${await gap()}`);
    assert.ok(await p.run<number>("document.querySelector('.toast').getBoundingClientRect().bottom") > high + 40, "it comes down with the nav");
  }, PHONE);
});

test("with less motion asked for it changes over at once", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p } = app, nav = thumb(app);
    const moving = () => p.run<string[]>("['.top', '.dock-full', '.dock-folded'].map((x) => getComputedStyle(document.querySelector(x)).transitionProperty).concat(getComputedStyle(document.querySelector('.dock'), '::before').transitionProperty).filter((x) => x !== 'none')");
    assert.equal((await moving()).length, 4);
    await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    assert.deepEqual(await moving(), []);
    await nav.scroll(400);
    await nav.is("folded");
    // There and then, with nothing on its way.
    assert.deepEqual(await p.run("[getComputedStyle(document.querySelector('.dock-full')).visibility, getComputedStyle(document.querySelector('.dock-folded')).opacity, document.getAnimations().length]"), ["hidden", "1", 0]);
  }, PHONE);
});

test("on a wide screen nothing floats: the tabs are along the top, with whose money beside the month", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p, all, text } = app;
    const wide = async () => {
      assert.deepEqual(await p.run("[document.querySelector('.dock'), document.documentElement.dataset.nav ?? null, document.documentElement.style.length]"), [null, null, 0]);
      assert.deepEqual(await all("nav.tabs .tab-label"), ["Overview", "Spending", "Budgets", "Investing", "Income", "Accounts"]);
      assert.deepEqual(await all(".top .seg.who button"), ["Together", "Alex", "Sam"]);
      // What needs you is Overview's here, as it was.
      assert.match(await text("nav.tabs a:first-child"), /^Overview\d, \d things? needs? you$/);
      assert.doesNotMatch(await text("nav.tabs a:nth-child(2)"), /\d/);
    };
    await wide();
    await p.run("scrollTo(0, 600)");
    await wide();
    // Turned to a phone's width and back again, it is one or the other.
    await p.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
    await p.until("!!document.querySelector('.dock') && !document.querySelector('nav.tabs, .top .who')", "the phone's nav");
    await p.cdp("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await p.until("!document.querySelector('.dock') && !!document.querySelector('nav.tabs')", "the tabs");
    await wide();
  });
});

test("Then N more is the way into the rest of the line: it names them, opens it, and takes the keyboard there", { skip: noBrowser }, async () => {
  await withApp(household(), "#spending", "#look-title", async (app) => {
    const { p, text, press, says, focused } = app;
    await says(".look .count", "3 things");
    const shown = () => p.run<boolean>("document.querySelector('.look-line').checkVisibility()");
    assert.equal(await text(".look-then"), "Then 2 moreNorthwind Studio, Samplecast Streaming");
    assert.equal(await shown(), false);
    await press(".look-queue", "Then 2 more");
    await p.until("document.activeElement.matches('.look-line li button')", "the keyboard to be in the line");
    assert.equal(await shown(), true);
    assert.equal(await p.run("document.querySelector('.look-then').getAttribute('aria-expanded')"), "true");
    assert.match(await focused(), /^Northwind Studio/);
    assert.ok(await p.run("(() => { const b = document.activeElement.getBoundingClientRect(); return b.top >= 0 && b.bottom <= document.querySelector('.dock-full').getBoundingClientRect().top; })()"), "and it is in view, clear of the nav");
    await press(".look-line", "Samplecast Streaming");
    await says("#look-title", "Samplecast Streaming");
    assert.equal(await shown(), false, "the one picked is on show above, and the line is put away");
    assert.match(await text(".look-then"), /^Then 2 moreSample Bistro, Northwind Studio$/);
  }, PHONE);
});
