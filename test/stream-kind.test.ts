// What kind of income a stream is decides how it is taxed. Giving a payer the name of a stream already on
// record ties it to that stream, and neither that nor picking another type for a stream changes its kind
// unless that has been confirmed: first over the API, then in a browser, where the app asks. Made-up values only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { addAccount, addIncomeSource, addPerson, setPayerSource } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { startServer } from "../src/server.ts";
import { type Page, findChromium, openPage } from "./helpers/browser.ts";
import { openSite } from "./helpers/site.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-streams-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Two W-2 streams, and two payers tied to neither: one to be given a stream's name, one that has a stream's name already. */
function household(name: string) {
  const path = join(dir, name);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  const checking = addAccount(db, { name: "Checking", type: "checking" });
  const add = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (?, ?, ?, ?, ?)");
  add.run(checking, today(), 120000, "PIXEL HERON STUDIO", "k1");
  add.run(checking, today(), 80000, "LANTERN WORKS", "k2");
  addIncomeSource(db, { name: "Northwind", kind: "w2", owner: "Alex" });
  addIncomeSource(db, { name: "Lantern Works", kind: "w2", owner: "Alex" });
  setPayerSource(db, "lantern works", null);
  setPayerSource(db, "pixel heron studio", null);
  const all = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    path,
    kinds: () => Object.fromEntries(all("SELECT name, kind FROM income_sources ORDER BY id").map((r) => [r.name, r.kind])),
    tied: () => Object.fromEntries(all("SELECT p.payer, s.name FROM payer_sources p LEFT JOIN income_sources s ON s.id = p.source_id ORDER BY 1").map((r) => [r.payer, r.name])),
    count: (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n,
    close: () => db.close(),
  };
}
const UNTIED = { "pixel heron studio": null, "lantern works": null };

test("POST /api/merchant: a stream's name with another kind is a 409 that names both, changes nothing, and goes through once confirmed", async () => {
  const h = household("api.db");
  const server = await startServer({ port: 0, dbPath: h.path });
  const post = async (fields: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
    const res = await fetch(`${server.url}/api/merchant`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "pixel heron studio", flow: "in", new_source: fields, ...rest }) });
    return { status: res.status, body: await res.json() as { error?: string; kind_conflict?: unknown } };
  };
  try {
    const before = h.kinds();
    const words: Record<string, string> = { "1099": "1099 work", business: "a business", other: "other income" };
    for (const [kind, said] of Object.entries(words)) {
      // In any capitals; and nothing but `true` is a yes.
      for (const fields of [{ name: "Northwind" }, { name: " nORTHWIND " }, { name: "Northwind", change_kind: false }, { name: "Northwind", change_kind: "true" }, { name: "Northwind", change_kind: 1 }]) {
        // Sent with another change, which is not made either.
        assert.deepEqual(await post({ ...fields, kind }, { kind: "one_off" }), {
          status: 409,
          body: {
            error: `That income stream is recorded as W-2 pay, and this would change it to ${said}. That changes your tax figures, so it has to be confirmed.`,
            kind_conflict: { current: "w2", requested: kind },
          },
        });
        assert.deepEqual([h.kinds(), h.tied(), h.count("income_overrides")], [before, UNTIED, 0]);
      }
    }
    // A flag beside new_source, and not in it, is no confirmation.
    assert.equal((await post({ name: "Northwind", kind: "1099" }, { change_kind: true })).status, 409);

    // The same kind is nothing to ask about: the payer is tied, as before.
    assert.equal((await post({ name: "northwind", kind: "w2" })).status, 200);
    assert.deepEqual([h.kinds(), h.tied()], [before, { ...UNTIED, "pixel heron studio": "Northwind" }]);
    // Confirmed: that stream changes, and no other.
    assert.equal((await post({ name: "Northwind", kind: "1099", change_kind: true })).status, 200);
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099" });
    assert.deepEqual((await post({ name: "Northwind", kind: "w2" })).body.kind_conflict, { current: "1099", requested: "w2" });
    // A name that is new has nothing to confirm, flag or no flag, and a kind that is not one is still refused.
    assert.equal((await post({ name: "Pixel Heron", kind: "business", change_kind: true })).status, 200);
    assert.equal((await post({ name: "Northwind", kind: "salary", change_kind: true })).status, 400);
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099", "Pixel Heron": "business" });
  } finally {
    server.close();
    h.close();
  }
});

test("POST /api/merchant: another kind for the stream picked is a 409 too, changes nothing, and goes through once confirmed", async () => {
  const h = household("picked.db");
  const server = await startServer({ port: 0, dbPath: h.path });
  const post = async (fields: Record<string, unknown>) => {
    const res = await fetch(`${server.url}/api/merchant`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "pixel heron studio", flow: "in", source: 1, ...fields }) });
    return { status: res.status, body: await res.json() as { error?: string; kind_conflict?: unknown } };
  };
  try {
    const before = h.kinds();
    for (const [kind, said] of [["1099", "1099 work"], ["business", "a business"], ["other", "other income"]] as const) {
      // Nothing but `true` is a yes, and one meant for new_source is not one for this.
      for (const flag of [{}, { change_kind: false }, { change_kind: "true" }, { change_kind: 1 }, { new_source: { name: "Northwind", kind: "w2", change_kind: true } }]) {
        assert.deepEqual(await post({ source_kind: kind, kind: "one_off", ...flag }), {
          status: 409,
          body: {
            error: `That income stream is recorded as W-2 pay, and this would change it to ${said}. That changes your tax figures, so it has to be confirmed.`,
            kind_conflict: { current: "w2", requested: kind },
          },
        });
        // The payer is not tied to it either, and nothing sent along is kept.
        assert.deepEqual([h.kinds(), h.tied(), h.count("income_overrides")], [before, UNTIED, 0]);
      }
    }
    // The kind it has is nothing to ask about, and neither is picking a stream and saying no kind.
    assert.equal((await post({ source_kind: "w2" })).status, 200);
    assert.equal((await post({})).status, 200);
    assert.deepEqual([h.kinds(), h.tied()], [before, { ...UNTIED, "pixel heron studio": "Northwind" }]);
    // Confirmed: that stream changes, and no other.
    assert.equal((await post({ source_kind: "1099", change_kind: true })).status, 200);
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099" });
    // Confirmed or not, there has to be such a kind and such a stream.
    assert.equal((await post({ source_kind: "salary", change_kind: true })).status, 400);
    assert.equal((await post({ source: 999, source_kind: "w2", change_kind: true })).status, 400);
    assert.equal((await post({ source: "auto", source_kind: "w2", change_kind: true })).status, 400);
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099" });
  } finally {
    server.close();
    h.close();
  }
});

const chromium = findChromium();
const skip = chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)";

const ASKING = "dialog[role=alertdialog]";

/** Opens the Income page on a household of its own, and hands over the ways a person has of using it. */
async function onIncome(name: string, use: (app: {
  h: ReturnType<typeof household>; p: Page; press: (within: string, name: string) => Promise<void>; fill: (label: string, value: string) => Promise<unknown>;
  field: (label: string) => Promise<void>; asked: () => Promise<string>; shown: () => Promise<void>; gone: () => Promise<void>; escape: () => Promise<void>; focused: () => Promise<[number, string]>;
}) => Promise<void>) {
  const h = household(name);
  let site: Awaited<ReturnType<typeof openSite>> | undefined;
  let page: Page | undefined;
  try {
    site = await openSite(h.path, process.env.HEARTH_TEST_WEB, true);
    page = await openPage(chromium!);
    const p = page;
    const button = (within: string, name: string) => `[...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
    // Pressed with the mouse and not from a script: a browser lets one Escape close every dialog that no one's press opened.
    const press = async (within: string, name: string) => {
      const at = await p.run<{ x: number; y: number }>(`(() => { const b = ${button(within, name)}; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await p.cdp("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    };
    const asked = () => p.run<string>(`document.querySelector('${ASKING}').textContent`);
    const shown = () => p.until(`!!document.querySelector('${ASKING}')`, "the question");
    const gone = () => p.until(`!document.querySelector('${ASKING}')`, "the question to go");
    /** Types or picks a value the way a person does, as far as React can tell. */
    const fill = (label: string, value: string) => p.run(`(() => {
      const el = [...document.querySelectorAll('dialog .field')].find((f) => f.querySelector('span').textContent === ${JSON.stringify(label)}).querySelector('input, select');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    })()`);
    await p.cdp("Page.navigate", { url: `${site.url}/#income` });
    await p.until("document.querySelectorAll('main .rowlink').length === 2 && !!document.querySelector('.ask')", "Income");
    await use({
      h, p, press, fill, asked, shown, gone,
      field: (label) => p.until(`[...document.querySelectorAll('dialog .field span')].some((s) => s.textContent === ${JSON.stringify(label)})`, label),
      escape: async () => { for (const type of ["keyDown", "keyUp"]) await p.cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); },
      // How many dialogs are open, and what has the keyboard.
      focused: () => p.run("[document.querySelectorAll('dialog').length, document.activeElement.textContent]"),
    });
  } finally {
    await page?.close();
    await site?.close();
    h.close();
  }
}

test("the app asks before a stream changes kind by way of its name: Cancel leaves it, and Change it changes it", { skip }, () =>
  onIncome("app.db", async ({ h, p, press, fill, field, asked, shown, gone, escape, focused }) => {
    const before = h.kinds();
    // The payer's dialog: a new stream, under a name that is taken, as another kind.
    await press("main td", "PIXEL HERON STUDIO");
    await field("Income stream");
    await fill("Income stream", "new");
    await field("Name");
    await fill("Name", "Northwind");
    await fill("Type", "1099");
    await press("dialog", "Save");
    await shown();
    assert.match(await asked(), /Northwind is recorded as W-2 job\. Change it to 1099 work\? This changes your tax figures\./);
    // The keyboard starts on the way out that changes nothing.
    assert.equal(await p.run("document.activeElement.textContent"), "Cancel");
    if (process.env.HEARTH_TEST_SHOT) (await import("node:fs")).writeFileSync(process.env.HEARTH_TEST_SHOT, Buffer.from((await p.cdp("Page.captureScreenshot")).data, "base64"));
    await press(ASKING, "Cancel");
    await gone();
    assert.deepEqual([h.kinds(), h.tied()], [before, UNTIED]);
    // The form is still there as it was filled in, with the keyboard in it, and Escape is a Cancel too.
    assert.deepEqual(await focused(), [1, "Save"]);
    await press("dialog", "Save");
    await shown();
    await escape();
    await gone();
    assert.deepEqual(await focused(), [1, "Save"]);
    assert.deepEqual([h.kinds(), h.tied()], [before, UNTIED]);
    // Confirmed.
    await press("dialog", "Save");
    await shown();
    await press(ASKING, "Change it");
    await p.until("!document.querySelector('dialog')", "the dialog to close");
    assert.deepEqual([h.kinds(), h.tied()], [{ ...before, Northwind: "1099" }, { ...UNTIED, "pixel heron studio": "Northwind" }]);

    // The question on the Income page, for a payer whose own name is a stream's.
    await p.until("document.querySelectorAll('.ask > div').length === 1", "one payer left to ask about");
    await press(".ask", "Business");
    await shown();
    assert.match(await asked(), /LANTERN WORKS is recorded as W-2 job\. Change it to Business\? This changes your tax figures\./);
    await press(ASKING, "Cancel");
    await gone();
    assert.equal(await p.run("document.activeElement.textContent"), "Business");
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099" });
    await press(".ask", "Business");
    await shown();
    await press(ASKING, "Change it");
    await p.until("!document.querySelector('.ask')", "nothing left to ask");
    assert.deepEqual([h.kinds(), h.tied()], [{ Northwind: "1099", "Lantern Works": "business" }, { "pixel heron studio": "Northwind", "lantern works": "Lantern Works" }]);
  }));

test("the app asks the same before the type of a stream on record is changed on the payer's form", { skip }, () =>
  onIncome("form.db", async ({ h, p, press, fill, field, asked, shown, gone, escape, focused }) => {
    const before = h.kinds();
    const closed = () => p.until("!document.querySelector('dialog')", "the dialog to close");
    const open = async () => {
      await press("main td", "PIXEL HERON STUDIO");
      await field("Income stream");
    };
    // A stream picked from the list, and another type for it.
    await open();
    await fill("Income stream", "1");
    await field("Type");
    await fill("Type", "1099");
    for (const back of [() => press(ASKING, "Cancel"), escape]) {
      await press("dialog", "Save");
      await shown();
      // Under the stream's own name, and not the payer's.
      assert.match(await asked(), /Change the type of income\?Northwind is recorded as W-2 job\. Change it to 1099 work\? This changes your tax figures\./);
      assert.deepEqual(await focused(), [2, "Cancel"]);
      await back();
      await gone();
      // Left as it was, the payer too, with the form still open and the keyboard where it had been.
      assert.deepEqual(await focused(), [1, "Save"]);
      assert.deepEqual([h.kinds(), h.tied()], [before, UNTIED]);
    }
    await press("dialog", "Save");
    await shown();
    await press(ASKING, "Change it");
    await closed();
    const tied = { ...UNTIED, "pixel heron studio": "Northwind" };
    assert.deepEqual([h.kinds(), h.tied()], [{ ...before, Northwind: "1099" }, tied]);

    // The stream the payer already belongs to, with nothing picked but the type.
    await p.until("[...document.querySelectorAll('main td small')].some((s) => s.textContent.includes('1099 work'))", "the new type on the page");
    await open();
    await field("Type");
    await fill("Type", "business");
    await press("dialog", "Save");
    await shown();
    assert.match(await asked(), /Northwind is recorded as 1099 work\. Change it to Business\? This changes your tax figures\./);
    await press(ASKING, "Cancel");
    await gone();
    assert.deepEqual(h.kinds(), { ...before, Northwind: "1099" });
    // Put back to what is recorded, there is nothing to ask and nothing to save.
    await fill("Type", "1099");
    await press("dialog", "Save");
    await closed();
    assert.deepEqual([h.kinds(), h.tied()], [{ ...before, Northwind: "1099" }, tied]);
  }));
