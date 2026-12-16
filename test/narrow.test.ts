// The narrowest phone with large text: 320px across at 150%. Only a browser can say whether a page
// fits, so this opens the pages that once did not, in light and dark, and measures them. It needs a
// Chromium on the machine and is skipped, saying so, where there is none.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openDb } from "../src/db.ts";
import { setBalance, setHolding } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { type Page, findChromium, openPage } from "./helpers/browser.ts";
import { seedDemo } from "./helpers/demo.ts";
import { openSite } from "./helpers/site.ts";

const WIDTH = 320;
const chromium = findChromium();
const skip = chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)";
type Site = Awaited<ReturnType<typeof openSite>>;
/** The app on the demo as it is, and on the demo with long names and large amounts added: a layout can hold with one and not the other. */
const sites: { data: string; site: Site; faces: string[] }[] = [];
let page: Page;

before(async () => {
  if (!chromium) return;
  for (const [data, faces] of [["the demo", ["as it is"]], ["long names", ["as it is", "wider"]]] as const) {
    const path = seedDemo(after, today());
    if (data === "long names") stretch(path);
    sites.push({ data, faces: [...faces], site: await openSite(path, process.env.HEARTH_TEST_WEB) });
  }
  page = await openPage(chromium);
});
after(async () => { try { await page?.close(); } finally { for (const { site } of sites) await site.close(); } });

/** Names and amounts longer than the demo's: some that can break at a space, some that have nowhere to. */
function stretch(path: string): void {
  const db = openDb(path);
  const [day, month] = [today(), today().slice(0, 7)];
  const broker = (db.prepare("SELECT id FROM accounts WHERE name = 'Brokerage'").get() as { id: number }).id;
  setHolding(db, { account: "Brokerage", symbol: "EXAMPLE-RETIREMENT-2055-INSTITUTIONAL", valueCents: 123456700, asOf: day, assetClass: "target_date" });
  setHolding(db, { account: "Brokerage", symbol: "EMERGINGMARKETSSMALLCAP", valueCents: 98765400, asOf: day, assetClass: "intl_stock" });
  setBalance(db, { account: "Brokerage", balanceCents: 222222100, asOf: day });
  db.prepare("UPDATE accounts SET name = 'Brokerage and Employee Sharebox Plan' WHERE id = ?").run(broker);
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (1, ?, ?, ?, ?, ?)");
  add.run(`${month}-01`, -123456789, "Exampleville Orthopaedic Rehabilitation Associates", "Professional Development and Education", "narrow1");
  add.run(`${month}-01`, -4321, "INTERNATIONALTRANSACTIONSERVICEFEEWITHOUTSPACES", "Telecommunications", "narrow2");
  add.run(`${month}-01`, 987654321, "Employer A Payroll", "Income", "narrow3");
  // Charges well over their merchant's usual, one of them already said to be fine, and a deposit from someone new.
  for (const [i, name] of ["Exampleville Orthopaedic Rehabilitation", "INTERNATIONALTRANSACTIONSERVICEFEE", "Checked Orthopaedic Rehabilitation"].entries()) {
    for (const ago of [80, 70, 60, 50]) add.run(new Date(Date.parse(day) - ago * 86_400_000).toISOString().slice(0, 10), -3000 - i, name, "Health", `usual${i}-${ago}`);
    const { lastInsertRowid } = add.run(`${month}-01`, -98765432, name, "Health", `unusual${i}`);
    if (i === 2) db.prepare("INSERT INTO charge_acks (transaction_id) VALUES (?)").run(lastInsertRowid);
  }
  add.run(`${month}-01`, 98765432, "PARKLINETUTORINGANDEDUCATIONSERVICESPAYROLL", null, "newpayer");
  const budget = db.prepare("INSERT INTO budgets (category, monthly_cents) VALUES (?, ?)");
  budget.run("Professional Development and Education", 100000000);
  budget.run("TELECOMMUNICATIONSANDINTERNETANDMOREOFIT", 123456);
  db.close();
}

/**
 * Everything wrong with how the page fits, in words: wider than the screen; text past the edge of
 * its tile; or two parts of one row on top of each other. What is cut short on purpose (an ellipsis)
 * or kept for a screen reader only is not measured beyond the page's width.
 */
const FAULTS = `(() => {
  const faults = [], doc = document.documentElement;
  if (innerWidth !== ${WIDTH} || doc.scrollWidth > ${WIDTH}) faults.push('the page is ' + Math.max(innerWidth, doc.scrollWidth) + 'px wide');
  if (getComputedStyle(doc).fontSize !== '24px') faults.push('the text is not at 150%');
  const tabs = [...document.querySelectorAll('.dock-tabs a')].map((a) => [a, a.getBoundingClientRect(), a.querySelector('.tab-label').getBoundingClientRect()]);
  if (tabs.length !== 6) faults.push('there are ' + tabs.length + ' tabs');
  for (const [a, box, label] of tabs) if (box.left < 0 || box.right > ${WIDTH} || box.bottom > innerHeight || label.width === 0 || label.left < 0 || label.right > ${WIDTH}) faults.push('the tab ' + a.textContent + ' is not all in view');
  for (const [, , x] of tabs) for (const [, , y] of tabs) if (x !== y && x.left < y.left && x.right > y.left && x.top < y.bottom && y.top < x.bottom) faults.push('two tabs run into each other');
  for (const open of document.querySelectorAll('dialog')) if (open.scrollWidth > open.clientWidth) faults.push('the dialog scrolls sideways: ' + open.scrollWidth + ' of ' + open.clientWidth);
  const said = (el) => JSON.stringify(el.textContent.trim().slice(0, 40));
  // A dialog scrolls up and down, so it is never cut short on purpose from side to side.
  const clipped = (el) => { for (let e = el; e && e !== document.body && e.tagName !== 'DIALOG'; e = e.parentElement) if (e.matches('.sr') || getComputedStyle(e).overflowX !== 'visible') return true; return false; };
  // Where the letters are, line by line, and not only the box they were given. Words for a screen reader only are nowhere.
  const letters = (el) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), found = [];
    for (let n; (n = walk.nextNode());) {
      if (n.parentElement.closest('.sr')) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      found.push(...[...r.getClientRects()].filter((b) => b.width > 0 && b.height > 0));
    }
    return found;
  };
  for (const tile of document.querySelectorAll('main .panel, main .head, main .home-story, main .home-chart, dialog')) {
    const box = tile.getBoundingClientRect(), style = getComputedStyle(tile);
    const [from, to] = [box.left + parseFloat(style.paddingLeft) - 1, box.right - parseFloat(style.paddingRight) + 1];
    for (const el of tile.querySelectorAll('*')) {
      if (clipped(el) || el.closest('svg') || ![...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
      const out = letters(el).find((b) => b.left < from || b.right > to);
      if (out) faults.push(said(el) + ' runs ' + Math.ceil(Math.max(out.right - to, from - out.left)) + 'px past its tile');
    }
  }
  for (const row of document.querySelectorAll('.bar-row, .slices li, main tr, dialog tr, .budget-line, .checked li, .rows > *, .txn, .day, .facets button, .quick button, .strip a, .strip ol, .look-open h3, .look-crumb, .look-queue ol button, .to-come header, .budget-sum > p, .budget-row, .no-budget li')) {
    if (clipped(row)) continue;
    const parts = [...row.children].flatMap((el) => (letters(el).length ? letters(el) : [el.getBoundingClientRect()]).map((b) => ({ el, b })));
    for (const x of parts) for (const y of parts) {
      if (x.el === y.el || parts.indexOf(x) > parts.indexOf(y)) continue;
      if (Math.min(x.b.right, y.b.right) - Math.max(x.b.left, y.b.left) > 1 && Math.min(x.b.bottom, y.b.bottom) - Math.max(x.b.top, y.b.top) > 3) faults.push(said(x.el) + ' is under ' + said(y.el));
    }
  }
  // What is drawn in a chart is placed by hand: all of it inside the drawing, and no two labels touching.
  for (const svg of document.querySelectorAll('main svg')) {
    const box = svg.getBoundingClientRect();
    const words = [...svg.querySelectorAll('text')].filter((el) => getComputedStyle(el).visibility === 'visible').map((el) => ({ el, b: el.getBoundingClientRect() }));
    for (const { el, b } of words) if (b.left < box.left - .5 || b.right > box.right + .5 || b.top < box.top - 1 || b.bottom > box.bottom + 1) faults.push(said(el) + ' is cut off at the edge of its chart');
    for (const x of words) for (const y of words) {
      if (words.indexOf(x) < words.indexOf(y) && Math.min(x.b.right, y.b.right) > Math.max(x.b.left, y.b.left) && Math.min(x.b.bottom, y.b.bottom) - Math.max(x.b.top, y.b.top) > 4) faults.push(said(x.el) + ' runs into ' + said(y.el) + ' in a chart');
    }
  }
  return [...new Set(faults)];
})()`;

const settled = "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(true), 60))))";
const LARGE = "document.documentElement.style.fontSize = '150%'";
// A phone with another typeface: the same words, about a twentieth wider.
const WIDER = "(() => { const s = document.createElement('style'); s.textContent = 'body, button, input, select { letter-spacing: .04em !important }'; document.documentElement.append(s); return true; })()";

/** Opens a dialog from what `opener` finds, goes to one of its tabs if there is one to go to, and says once `there` is in it. */
const dialog = (opener: string, there: string, tab?: string) => `(() => {
  const open = document.querySelector('dialog');
  if (!open) { (${opener})?.click(); return false; }
  ${tab ? `const tab = open.querySelector('#tab-${tab}'); if (tab?.getAttribute('aria-selected') !== 'true') { tab?.click(); return false; }` : ""}
  return !!open.querySelector(${JSON.stringify(there)});
})()`;
const named = (what: string, name: string) => `[...document.querySelectorAll('${what}')].find((b) => b.textContent.trim().startsWith('${name}'))`;

const PAGES = [
  { name: "Overview, the budgets", hash: "#overview", ready: "document.querySelectorAll('.budget').length > 3" },
  { name: "Overview, where it went", hash: "#overview", ready: "document.querySelectorAll('.home-chart .donut-label').length > 0" },
  { name: "Overview, what needs you", hash: "#overview", ready: "document.querySelectorAll('.need').length > 1" },
  { name: "Budgets, being typed in", hash: "#overview", ready: "(() => { if (document.querySelector('dialog .budget-ask')) return true; const open = document.querySelector('dialog') ? document.querySelector('.budget-table .btn') : document.querySelector('.budgets .btn'); open?.click(); return false; })()" },
  { name: "Investments, the holdings", hash: "#investments", ready: "document.querySelectorAll('.holdings .bar-row').length > 3" },
{ name: "Spending, with everything opened", hash: "#spending", ready: "(() => { for (const b of document.querySelectorAll('main button[aria-expanded=false]')) b.click(); for (const more of document.querySelectorAll('.look details')) more.open = true; return document.querySelectorAll('.facets li').length > 3 && document.querySelectorAll('.ledger button.txn').length > 5 && document.querySelectorAll('.strip a').length > 3; })()" },
  { name: "Spending, a deposit in the queue", hash: "#spending", ready: "(() => { if (document.querySelector('.look-open .look-why')) return true; [...document.querySelectorAll('.look-queue ol button')].find((b) => b.textContent.includes('New deposit'))?.click(); return false; })()" },
  { name: "Spending, narrowed to what recurs", hash: "#spending?show=recurring", ready: "(() => { for (const b of document.querySelectorAll('main button[aria-expanded=false]')) b.click(); return document.querySelectorAll('.recurring .renewal-asks li').length > 3 && document.querySelectorAll('.ledger button.txn').length > 5; })()" },
  { name: "Budgets", hash: "#budgets", ready: "document.querySelectorAll('.budget-row').length > 3 && !!document.querySelector('.no-budget li')" },
  { name: "Net worth, what moved and where it sits", hash: "#net-worth", ready: "document.querySelectorAll('.rows.moved > *').length > 3 && document.querySelectorAll('.bar-row').length > 2 && document.querySelectorAll('.chart text').length > 4" },
  { name: "Income", hash: "#income", ready: "document.querySelectorAll('main .panel').length > 2" },
  { name: "Setup", hash: "#setup", ready: "document.querySelectorAll('.acct').length > 3" },
  { name: "Accounts", hash: "#accounts", ready: "document.querySelectorAll('.acct-row').length > 5" },
  { name: "Transactions", hash: "#transactions", ready: "document.querySelectorAll('.txns tbody tr').length > 5" },
  { name: "The Household dialog", hash: "#overview", ready: dialog(named(".menu-items button", "Household"), "select") },
  { name: "The Bank sync dialog", hash: "#overview", ready: dialog(named(".menu-items button", "Bank sync"), "input[type=radio]") },
  { name: "The pay stub dialog", hash: "#income", ready: dialog(named("main button", "Add pay stub"), ".stub-extras") },
  { name: "A merchant's dialog", hash: "#spending", ready: dialog(`${named("main button.txn", "Sample Court")} ?? document.querySelector(".ledger .more button")`, "input[type=radio]") },
  { name: "Adding an account", hash: "#accounts", ready: dialog(named("main button", "Add account"), "select") },
  ...["balance", "positions", "vesting", "import", "details"].map((tab) => (
    { name: `An account's dialog, ${tab}`, hash: "#accounts", ready: dialog(named("main .acct-row", "Brokerage"), tab === "balance" || tab === "details" ? "[role=tabpanel] input" : tab === "vesting" ? "table tbody tr" : "input[type=file]", tab) })),
];
for (const { name, hash, ready } of PAGES) {
  test(`${name}: fits a ${WIDTH}px phone with text at 150%, light and dark`, { skip }, async () => {
    const faults: string[] = [];
    for (const { data, site, faces } of sites) for (const theme of ["light", "dark"]) {
      // Large text set in the browser is there before the page is; some people change it, or have an extension change it, once
      // the app is up, on this page or on another before coming to this one.
      for (const when of ["from the start", "once open", "on another page first"]) {
        await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
        await page.cdp("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: 780, deviceScaleFactor: 1, mobile: true });
        await page.cdp("Page.navigate", { url: "about:blank" });
        const early = when === "from the start" && await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `new MutationObserver((_, o) => { if (document.head) { o.disconnect(); ${LARGE}; } }).observe(document, { childList: true, subtree: true })` });
        const elsewhere = when === "on another page first";
        await page.cdp("Page.navigate", { url: `${site.url}/${elsewhere ? "#accounts" : hash}` });
        if (elsewhere) {
          await page.until("document.querySelectorAll('.acct-row').length > 5", "Accounts");
          await page.run(LARGE);
          await page.run(settled);
          await page.run(`location.hash = '${hash}'`);
        }
        await page.until(`location.hash === '${hash}' && ${ready}`, name);
        if (early) await page.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: early.identifier });
        if (when === "once open") await page.run(LARGE);
        for (const face of faces) {
          if (face === "wider") await page.run(WIDER);
          await page.run(settled);
          faults.push(...(await page.run<string[]>(FAULTS)).map((fault) => `${data}, ${theme}, large ${when}, typeface ${face}: ${fault}`));
        }
      }
    }
    assert.deepEqual(faults, []);
  });
}
