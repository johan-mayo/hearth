// The receipts that undoing goes by (src/receipt.ts): each is good once, for the one change it came with, and not after
// anything else has changed the same thing, however that was done. And the server's log never has one. Made-up values only.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { asOne } from "../src/as-one.ts";
import { type Db, inTransaction, openDb } from "../src/db.ts";
import { changeNeeds } from "../src/needs.ts";
import { isReceipt, newReceipt, sameReceipt } from "../src/receipt.ts";
import { changeRecurring } from "../src/recurring-actions.ts";
import { startServer } from "../src/server.ts";
import { everything } from "./helpers/older.ts";
import { renewals } from "./helpers/renewals.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-receipts-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a receipt is 256 random bits, and only the very same one is taken for it", () => {
  const some = Array.from({ length: 1000 }, newReceipt);
  assert.equal(new Set(some).size, some.length);
  for (const r of some) assert.ok(isReceipt(r) && Buffer.from(r, "base64url").length === 32, r);
  const [a, b] = some as [string, string];
  assert.deepEqual([sameReceipt(a, a), sameReceipt(a, b), sameReceipt(a, a.slice(1)), sameReceipt(a, `${a}A`), sameReceipt("", ""), sameReceipt(a, a.toLowerCase())], [true, false, false, false, false, false]);
  for (const bad of [undefined, null, 5, "", [a], a.slice(1), `${a}=`, `${a}\n`, ` ${a}`, "é".repeat(43)]) assert.ok(!isReceipt(bad), JSON.stringify(bad));
});

test("no receipt reaches the log, not even when undoing goes wrong in the server itself", async (t) => {
  const home = renewals(join(dir, "log.db"));
  home.monthly(20, 12, "Samplecast", "Streaming");
  home.db.close();
  const logged: string[] = [];
  for (const how of ["log", "warn", "error", "info"] as const) t.mock.method(console, how, (...said: unknown[]) => { logged.push(said.map(String).join(" ")); });
  const server = await startServer({ port: 0, dbPath: home.path });
  try {
    const post = async (body: object) => { const res = await fetch(`${server.url}/api/recurring`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
    const { id, receipt } = (await post({ action: "confirm", merchant: "samplecast" })).body;
    assert.ok(isReceipt(receipt));
    assert.equal((await post({ action: "undo", id, receipt: newReceipt() })).status, 409);
    assert.deepEqual(logged, []);
    // What was kept can't be read: a fault of the server's own, which it does log.
    const db = openDb(home.path);
    db.prepare("UPDATE recurring_undos SET was = ?").run(`not JSON ${receipt}`);
    db.close();
    const failed = await post({ action: "undo", id, receipt });
    assert.equal(failed.status, 500);
    assert.ok(logged.length > 0);
    for (const text of [...logged, JSON.stringify(failed.body)]) assert.ok(!text.includes(receipt), text);
  } finally {
    server.close();
  }
});

// ── Good once, for one change ────────────────────────────────────────────────

const TODAY = "2026-12-14", MONTH = "2026-12";
const PAYERS = ["example studio", "sample tutoring payroll"];
const LATE = { status: 409, message: "That can't be undone any more." };
let n = 0;

/** Two things that renew and two new payers, changed as the page changes them. */
function household() {
  const h = renewals(join(dir, `h${n++}.db`));
  h.monthly(1, 1500, "Sample Rent", "Housing");
  h.monthly(20, 12, "Samplecast", "Streaming");
  h.charge(`${MONTH}-04`, -1800, "Example Studio");
  h.charge(`${MONTH}-03`, -640, "Sample Tutoring Payroll");
  const act = (action: string, fields: object = {}) => changeRecurring(h.db, { action, ...fields }, TODAY);
  const back = (done: { id: number; receipt: string | null }) => act("undo", { id: done.id, receipt: done.receipt });
  const confirm = () => changeNeeds(h.db, { action: "confirm_deposits", month: MONTH, payers: PAYERS }, TODAY) as { confirmed: number; receipt: string };
  const unconfirm = (receipt: unknown) => changeNeeds(h.db, { action: "undo_confirm_deposits", receipt }, TODAY) as { undone: number };
  const rows = () => everything(h.db, ["income_overrides", "income_override_receipts", "recurring_items", "recurring_nudges", "recurring_undos"]);
  return { ...h, act, back, confirm, unconfirm, rows };
}

test("the same receipt a second time does nothing, and that doesn't depend on the database clearing up after a deleted row", () => {
  for (const cascades of ["ON", "OFF"]) {
    const h = household();
    h.db.exec(`PRAGMA foreign_keys = ${cascades}`);
    const start = h.rows();

    const { confirmed, receipt } = h.confirm();
    assert.equal(confirmed, 2);
    assert.deepEqual(h.unconfirm(receipt), { undone: 2 });
    assert.deepEqual(h.rows(), start, cascades); // no answer, and no receipt left behind
    assert.deepEqual(h.unconfirm(receipt), { undone: 0 });
    // Nor is it good for the same answers given again.
    h.confirm();
    const again = h.rows();
    assert.deepEqual(h.unconfirm(receipt), { undone: 0 });
    assert.deepEqual(h.rows(), again);

    // One that the undo takes off the list, one that it leaves there, and one with an answer of its own.
    const confirmedItem = h.act("confirm", { merchant: "samplecast" });
    h.back(confirmedItem);
    assert.deepEqual(h.rows(), again, cascades);
    assert.throws(() => h.back(confirmedItem), { status: 404 }); // gone, and so is its receipt
    const { id } = h.act("confirm", { merchant: "samplecast" });
    assert.throws(() => h.back({ ...confirmedItem, id }), LATE);
    h.charge("2026-12-10", 15, "Samplecast", "Streaming");
    const before = everything(h.db, ["recurring_items", "recurring_nudges"]);
    for (const done of [() => h.act("move", { id, section: "bill" }), () => h.act("accept_price", { id, amount_cents: 1500 }), () => h.act("remove", { id })]) {
      const changed = done();
      h.back(changed);
      const now = h.rows();
      assert.deepEqual(everything(h.db, ["recurring_items", "recurring_nudges"]), before, cascades);
      assert.deepEqual(now.recurring_undos, []);
      assert.throws(() => h.back(changed), LATE);
      assert.deepEqual(h.rows(), now);
    }
  }
});

test("a receipt is no good for another item, or for the other kind of undo", () => {
  const h = household();
  const deposits = h.confirm();
  const [a, b] = [h.act("confirm", { merchant: "samplecast" }), h.act("confirm", { merchant: "sample rent" })];
  const now = h.rows();
  assert.throws(() => h.back({ id: b.id, receipt: a.receipt }), LATE);
  assert.throws(() => h.back({ id: a.id, receipt: b.receipt }), LATE);
  for (const { id } of [a, b]) assert.throws(() => h.back({ id, receipt: deposits.receipt }), LATE);
  for (const { receipt } of [a, b]) assert.deepEqual(h.unconfirm(receipt), { undone: 0 });
  assert.deepEqual(h.rows(), now);
  // None of which used any of them up.
  for (const done of [a, b]) h.back(done);
  assert.deepEqual(h.unconfirm(deposits.receipt), { undone: 2 });
});

test("over HTTP: an undo works once, and is refused the second time or under the other address", async () => {
  const h = household();
  h.db.close();
  const server = await startServer({ port: 0, dbPath: h.path });
  try {
    const post = async (at: string, body: object) => { const res = await fetch(`${server.url}/api/${at}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() as any }; };
    const { id, receipt } = (await post("recurring", { action: "add", name: "Example Club", amount_cents: 900, cadence: "monthly" })).body;
    const moved = (await post("recurring", { action: "move", id, section: "bill" })).body.receipt;
    assert.deepEqual(await post("needs", { action: "undo_confirm_deposits", receipt: moved }), { status: 200, body: { undone: 0 } });
    assert.equal((await post("recurring", { action: "undo", id, receipt })).status, 409);
    assert.equal((await post("recurring", { action: "undo", id, receipt: moved })).status, 200);
    assert.deepEqual(await post("recurring", { action: "undo", id, receipt: moved }), { status: 409, body: { error: LATE.message } });
  } finally {
    await server.close();
  }
});

// ── Not after anything else ──────────────────────────────────────────────────

test("an undo is refused once the item's rows have been changed by anything else, even within the same second", () => {
  const writes: [string, (db: Db, id: number) => void][] = [
    ["a detail", (db, id) => db.prepare("UPDATE recurring_items SET amount_cents = 1777 WHERE id = ?").run(id)],
    ["whose it is", (db, id) => db.prepare("UPDATE recurring_items SET owner = 'Sam', owner_set = 1 WHERE id = ?").run(id)],
    ["only when", (db, id) => db.prepare("UPDATE recurring_items SET updated_at = '2031-01-01 00:00:00' WHERE id = ?").run(id)],
    ["an answer changed", (db, id) => db.prepare("UPDATE recurring_nudges SET decision = 'accepted' WHERE item_id = ?").run(id)],
    ["an answer taken away", (db, id) => db.prepare("DELETE FROM recurring_nudges WHERE item_id = ?").run(id)],
    ["another answer", (db, id) => db.prepare("INSERT INTO recurring_nudges (item_id, kind, decision) VALUES (?, 'unused', 'dismissed')").run(id)],
  ];
  for (const [what, write] of writes) {
    const h = household();
    const { id } = h.act("confirm", { merchant: "samplecast" });
    h.charge("2026-12-10", 15, "Samplecast", "Streaming");
    const other = h.act("confirm", { merchant: "sample rent" });
    const done = h.act("keep_price", { id, amount_cents: 1500 });
    write(h.db, id);
    const now = h.rows();
    assert.throws(() => h.back(done), LATE, what);
    assert.deepEqual(h.rows(), now, what);
    h.back(other); // it is that item's own rows that count, and no other's
  }
});

test("what undoing goes by is written in one place for each table, so nothing can change them behind its back", () => {
  const ALLOWED: Record<string, string[]> = {
    income_overrides: ["ledger.ts"], income_override_receipts: ["ledger.ts"],
    // In ledger.ts, somebody renamed or removed, after which every receipt on the list is void.
    recurring_items: ["ledger.ts", "recurring-actions.ts"], recurring_undos: ["ledger.ts", "recurring-actions.ts"], recurring_nudges: ["recurring-actions.ts"],
    budgets: ["budgets.ts"], budget_undos: ["budgets.ts"],
  };
  const src = join(import.meta.dirname, "../src");
  const files = readdirSync(src).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(src, f), "utf8")] as const);
  for (const [table, allowed] of Object.entries(ALLOWED)) {
    const writes = new RegExp(`\\b(INSERT\\s+(OR\\s+\\w+\\s+)?INTO|REPLACE\\s+INTO|UPDATE(\\s+OR\\s+\\w+)?|DELETE\\s+FROM)\\s+["'\`\\[]?${table}\\b`, "i");
    assert.deepEqual(files.filter(([, text]) => writes.test(text)).map(([f]) => f).sort(), allowed, table);
  }
  // And in ledger.ts, one function writes the answers about payers.
  const ledger = files.find(([f]) => f === "ledger.ts")![1];
  const start = ledger.indexOf("export function setIncomeOverride("), end = ledger.indexOf("\n}\n", start);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(ledger.slice(0, start) + ledger.slice(end), /(INTO|UPDATE|FROM)\s+income_override/i);
});

// ── All or nothing ───────────────────────────────────────────────────────────

test("an undo that fails half way changes nothing, and its receipt is still good", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.charge("2026-12-10", 15, "Samplecast", "Streaming");
  h.act("keep_price", { id, amount_cents: 1500 });
  const moved = h.act("move", { id, section: "bill" });
  const deposits = h.confirm();
  const now = h.rows();
  // The item is back by the time its answer is refused; the first payer's answer is gone by the time the second's is.
  h.db.exec("CREATE TRIGGER no_answers BEFORE INSERT ON recurring_nudges BEGIN SELECT RAISE(ABORT, 'stop here'); END");
  h.db.exec(`CREATE TRIGGER no_payer BEFORE DELETE ON income_overrides WHEN OLD.payer = '${PAYERS[1]}' BEGIN SELECT RAISE(ABORT, 'stop here'); END`);
  assert.throws(() => h.back(moved), /stop here/);
  assert.throws(() => h.unconfirm(deposits.receipt), /stop here/);
  assert.deepEqual(h.rows(), now);
  h.db.exec("DROP TRIGGER no_answers; DROP TRIGGER no_payer");
  assert.equal(h.back(moved).item!.section, "subscription");
  assert.deepEqual(h.unconfirm(deposits.receipt), { undone: 2 });
});

test("what went wrong is what is said, even when SQLite has undone everything by itself", () => {
  const h = household();
  const deposits = h.confirm();
  const now = h.rows();
  h.db.exec("CREATE TRIGGER all_gone BEFORE DELETE ON income_overrides BEGIN SELECT RAISE(ROLLBACK, 'the real reason'); END");
  const undo = () => h.unconfirm(deposits.receipt);
  for (const how of [undo, () => inTransaction(h.db, undo), () => asOne(h.db, undo)]) {
    assert.throws(how, /the real reason/);
    assert.deepEqual(h.rows(), now);
  }
  h.db.exec("DROP TRIGGER all_gone");
  assert.deepEqual(undo(), { undone: 2 }); // and nothing is left open
});

/** From here on this handle can't go back, as when SQLite is busy, though nothing has been undone. */
function cantGoBack(db: Db): void {
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => { if (sql.startsWith("ROLLBACK")) throw new Error("database is locked"); exec(sql); };
}

test("when going back fails and SQLite hasn't undone it either, the handle is closed, so nothing half done is ever saved", () => {
  for (const through of [(_: Db, fn: () => unknown) => fn(), inTransaction, asOne]) {
    const h = household();
    const deposits = h.confirm();
    const now = h.rows();
    // The first payer's answer is gone by the time the second's is refused.
    h.db.exec(`CREATE TRIGGER no_payer BEFORE DELETE ON income_overrides WHEN OLD.payer = '${PAYERS[1]}' BEGIN SELECT RAISE(ABORT, 'the real reason'); END`);
    cantGoBack(h.db);
    assert.throws(() => through(h.db, () => h.unconfirm(deposits.receipt)), /the real reason/);
    assert.equal(h.db.isOpen, false);
    const next = openDb(h.path); // and it isn't kept waiting
    assert.deepEqual(everything(next, ["income_overrides", "income_override_receipts", "recurring_items", "recurring_nudges", "recurring_undos"]), now);
    next.exec("DROP TRIGGER no_payer");
    assert.deepEqual(changeNeeds(next, { action: "undo_confirm_deposits", receipt: deposits.receipt }, TODAY), { undone: 2 });
    next.close();
  }
  // A plain transaction, with no change of ours inside it.
  const h = household(), now = h.rows();
  cantGoBack(h.db);
  assert.throws(() => inTransaction(h.db, () => { h.db.exec("DELETE FROM transactions"); h.confirm(); throw new Error("the real reason"); }), /the real reason/);
  assert.equal(h.db.isOpen, false);
  const next = openDb(h.path);
  assert.deepEqual([everything(next, ["income_overrides", "income_override_receipts", "recurring_items", "recurring_nudges", "recurring_undos"]), (next.prepare("SELECT COUNT(*) AS n FROM transactions").get() as { n: number }).n > 0], [now, true]);
  next.close();
});

test("the server opens the database again for the next change after one it couldn't go back on", async (t) => {
  const h = household();
  h.db.exec(`CREATE TRIGGER no_payer BEFORE INSERT ON income_overrides WHEN NEW.payer = '${PAYERS[1]}' BEGIN SELECT RAISE(ABORT, 'the real reason'); END`);
  const now = h.rows();
  const logged: string[] = [];
  t.mock.method(console, "error", (said: string) => { logged.push(said); });
  const server = await startServer({ port: 0, dbPath: h.path });
  const confirm = async () => (await fetch(`${server.url}/api/needs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "confirm_deposits", month: MONTH, payers: PAYERS }) })).status;
  const exec = DatabaseSync.prototype.exec;
  try {
    const broken = t.mock.method(DatabaseSync.prototype, "exec", function (this: Db, sql: string) { if (sql.startsWith("ROLLBACK")) throw new Error("database is locked"); exec.call(this, sql); });
    assert.equal(await confirm(), 500);
    broken.mock.restore();
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /src\/needs\.ts/, "the log says what went wrong, not what came of closing it");
    assert.deepEqual(h.rows(), now);
    h.db.exec("DROP TRIGGER no_payer");
    assert.equal(await confirm(), 200);
  } finally {
    server.close();
  }
});

test("a database from between two unfinished versions is refused as it is, and not used without the column it lacks", () => {
  for (const [table, column] of [["recurring_undos", "became"], ["budget_undos", "became_set_at"]]) {
    const h = household();
    h.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    h.db.close();
    chmodSync(h.path, 0o640);
    for (let i = 0; i < 2; i++) assert.throws(() => openDb(h.path), new RegExp(`unfinished version of Hearth: ${table} has no ${column}\\. Nothing was changed`));
    assert.equal(statSync(h.path).mode & 0o777, 0o640, "its mode included");
  }
});

test("only the columns a table has are put back, whatever names are in what was kept", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.charge("2026-12-10", 15, "Samplecast", "Streaming");
  h.act("keep_price", { id, amount_cents: 1500 });
  const before = everything(h.db, ["recurring_items", "recurring_nudges"]);
  const moved = h.act("move", { id, section: "bill" });
  const { was } = h.db.prepare("SELECT was FROM recurring_undos").get() as { was: string };
  const rows = JSON.parse(was) as { items: object[]; answers: object[] };
  const odd = { gone_since: 1, "name) VALUES ('x'); DROP TABLE recurring_nudges; --": 2, rowid: 99 };
  h.db.prepare("UPDATE recurring_undos SET was = ?").run(JSON.stringify({ items: rows.items.map((r) => ({ ...odd, ...r })), answers: rows.answers.map((r) => ({ ...r, ...odd })) }));
  h.back(moved);
  assert.deepEqual(everything(h.db, ["recurring_items", "recurring_nudges"]), before);
});
