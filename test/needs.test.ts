// What can be settled in one press (src/needs.ts): confirming new deposits, and saying an unusual charge
// is fine, each with its way back. Made-up households in throwaway databases.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type Db, openDb, openReadOnly } from "../src/db.ts";
import { CONFIRM_MAX, CONFIRM_MAX_KEY } from "../src/home.ts";
import { addAccount, addPerson, setIncomeOverride, setRecurringOverride } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { changeNeeds } from "../src/needs.ts";
import { monthOverview } from "../src/overview.ts";
import { startServer } from "../src/server.ts";
import { changeMerchant } from "../src/setup.ts";
import { addMonths } from "../src/spending.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";
import { copyInto, everything, openAsOf, schema, version } from "./helpers/older.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-needs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14";
const MONTH = "2026-12";
let n = 0;

/** Alex and Sam, with a joint account and one each, a year on record, two new payers, and a dinner on each card well over its usual. */
function household() {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const joint = addAccount(db, { name: "Checking", type: "checking" });
  const alex = addAccount(db, { name: "Alex Checking", type: "checking", owner: "Alex" });
  const sam = addAccount(db, { name: "Sam Checking", type: "checking", owner: "Sam" });
  let key = 0;
  const post = (date: string, cents: number, description: string, category: string | null = null, id = joint) =>
    Number(db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, tax_tag, notes, dedupe_key) VALUES (?, ?, ?, ?, ?, 'medical', 'a note', ?)").run(id, date, cents, description, category, `k${key++}`).lastInsertRowid);
  post("2026-01-05", -100, "Opening purchase");
  for (const [name, id] of [["Sample Bistro", joint], ["Alex Diner", alex], ["Sam Cafe", sam]] as const) for (const day of ["2026-10-03", "2026-10-19", "2026-11-07", "2026-11-21"]) post(day, -3000, name, "Dining", id);
  const charges = { joint: post(`${MONTH}-10`, -9000, "Sample Bistro", "Dining"), alex: post(`${MONTH}-11`, -8000, "Alex Diner", "Dining", alex), sam: post(`${MONTH}-12`, -7000, "Sam Cafe", "Dining", sam), plain: post(`${MONTH}-09`, -3100, "Sample Bistro", "Dining") };
  post(`${MONTH}-04`, 180000, "Example Studio #4471");
  post(`${MONTH}-03`, 64000, "Sample Tutoring Payroll");
  const home = (owner?: string, month = MONTH) => monthOverview(db, month, TODAY, owner).home;
  const act = (body: Record<string, unknown>) => changeNeeds(db, body, TODAY) as any;
  const answers = () => db.prepare("SELECT payer, kind FROM income_overrides ORDER BY payer").all().map((r) => ({ ...r }));
  const acks = () => (db.prepare("SELECT transaction_id FROM charge_acks ORDER BY 1").all() as { transaction_id: number }[]).map((r) => r.transaction_id);
  return { db, path, joint, alex, sam, charges, post, home, act, answers, acks };
}
const PAYERS = ["example studio", "sample tutoring payroll"];
const CONFIRMED = [{ payer: "example studio", kind: "one_off" }, { payer: "sample tutoring payroll", kind: "recurring" }];
const row = (home: ReturnType<ReturnType<typeof household>["home"]>, id: string) => home.needs.find((x) => x.id === id);
const flagged = (list: { transaction_id: number }[]) => list.map((c) => c.transaction_id);

// ── The table ────────────────────────────────────────────────────────────────

test("the table of checked charges is added to a new database and to either earlier one, and nothing that was there is touched", async () => {
  const fresh = openDb(join(dir, "fresh.db"));
  for (const from of [12, 13]) {
    const path = join(dir, `v${from}.db`);
    const before = (await openAsOf(from, dir))(path);
    assert.equal(version(before), from);
    assert.ok(!schema(before).some((t) => t.name === "charge_acks"));
    copyInto(before, seedDemo(after));
    const [was, wasSchema] = [everything(before), schema(before)];
    assert.ok(was.transactions!.length > 100);
    assert.equal(was.budgets?.length, from === 13 ? 5 : undefined);
    before.close();

    const now = openDb(path);
    assert.ok(version(now) >= 14);
    assert.deepEqual([version(now), schema(now)], [version(fresh), schema(fresh)]);
    assert.deepEqual(everything(now, Object.keys(was)), was);
    for (const thing of wasSchema) assert.deepEqual(schema(now).find((t) => t.name === thing.name), thing, thing.name);
    assert.deepEqual(everything(now, ["charge_acks"]), { charge_acks: [] });
    // Opening it again does nothing more.
    const reached = everything(now);
    now.close();
    const again = openDb(path);
    assert.deepEqual([version(again), everything(again)], [version(fresh), reached]);
    again.close();
  }
  fresh.close();
});

test("a mark needs a charge to be on, there is one to a charge, and it goes if the charge ever does", () => {
  const { db, charges, acks } = household();
  const mark = (id: number | null) => db.prepare("INSERT INTO charge_acks (transaction_id) VALUES (?)").run(id);
  assert.throws(() => mark(999999), /FOREIGN KEY/);
  mark(charges.joint);
  mark(charges.alex);
  assert.throws(() => mark(charges.joint), /UNIQUE/);
  db.prepare("DELETE FROM transactions WHERE id = ?").run(charges.joint); // nothing in Hearth does this
  assert.deepEqual(acks(), [charges.alex]);
});

// ── Deposits ─────────────────────────────────────────────────────────────────

test("confirming files each deposit as it was guessed, and undoing asks about them again exactly as before", () => {
  const h = household();
  const [before, rows] = [h.home(), everything(h.db)];
  const need = row(before, "deposits")!;
  assert.deepEqual([need.button.label, need.button.effect], ["Confirm 2 deposits", "Marks both as income, as Hearth guessed. Nothing else changes."]);
  assert.deepEqual(need.write, { action: "confirm_deposits", month: MONTH, payers: PAYERS });

  const answer = h.act({ ...need.write as object });
  assert.deepEqual([answer.confirmed, answer.skipped], [2, 0]);
  assert.match(answer.receipt, /^[\w-]{43}$/);
  assert.deepEqual(h.answers(), CONFIRMED);
  assert.equal(row(h.home(), "deposits"), undefined);
  assert.equal(monthOverview(h.db, MONTH, TODAY).money_in.questions, 0);
  // The answers are all that changed, and the money is counted as it was.
  const { income_overrides, income_override_receipts, ...others } = everything(h.db);
  assert.deepEqual(others, Object.fromEntries(Object.entries(rows).filter(([table]) => !/^income_override/.test(table))));
  assert.deepEqual([income_overrides!.length, income_override_receipts!.length], [2, 2]);
  assert.equal(monthOverview(h.db, MONTH, TODAY).money_in.total_cents, 244000);

  assert.deepEqual(h.act({ action: "undo_confirm_deposits", receipt: answer.receipt }), { undone: 2 });
  assert.deepEqual(h.home(), before);
  assert.deepEqual(everything(h.db), rows);
});

test("only what is still being asked about is confirmed: a second press, an answer given since, and a name nobody asked about are passed over", () => {
  const h = household();
  const counts = ({ confirmed, skipped, receipt }: any) => { assert.equal(receipt !== null, confirmed > 0); return [confirmed, skipped]; };
  assert.deepEqual(counts(h.act({ action: "confirm_deposits", month: MONTH, payers: [PAYERS[0], PAYERS[0]] })), [1, 0]);
  assert.deepEqual(h.answers(), [CONFIRMED[0]]);
  assert.deepEqual(counts(h.act({ action: "confirm_deposits", month: MONTH, payers: PAYERS })), [1, 1]);
  assert.deepEqual(h.act({ action: "confirm_deposits", month: MONTH, payers: PAYERS }), { confirmed: 0, skipped: 2, receipt: null });
  assert.deepEqual(h.answers(), CONFIRMED);

  // Somebody's own answer is never written over, whatever is sent.
  const own = household();
  setIncomeOverride(own.db, PAYERS[0]!, "not_income");
  assert.deepEqual(counts(own.act({ action: "confirm_deposits", month: MONTH, payers: PAYERS })), [1, 1]);
  assert.deepEqual(own.answers(), [{ payer: PAYERS[0], kind: "not_income" }, CONFIRMED[1]]);

  // Not asked about: never seen, seen before, a merchant, what the bank filed as a transfer, or the right name in the wrong month.
  const other = household();
  other.post("2026-11-05", 365000, "Employer A Payroll");
  other.post(`${MONTH}-05`, 365000, "Employer A Payroll");
  other.post(`${MONTH}-06`, 50000, "From Savings", "Transfer");
  const none = everything(other.db);
  assert.deepEqual(other.act({ action: "confirm_deposits", month: MONTH, payers: ["nobody", "employer a payroll", "sample bistro", "from savings", "Example Studio", "__proto__"] }), { confirmed: 0, skipped: 6, receipt: null });
  assert.deepEqual(other.act({ action: "confirm_deposits", month: "2026-11", payers: PAYERS }), { confirmed: 0, skipped: 2, receipt: null });
  assert.deepEqual(everything(other.db), none);
});

test("in the first month on record nothing is asked about, so nothing can be confirmed", () => {
  const db = openDb(join(dir, "first.db"));
  const id = addAccount(db, { name: "Checking", type: "checking" });
  db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (?, '2026-12-04', 180000, 'Example Studio', 'a')").run(id);
  assert.deepEqual(changeNeeds(db, { action: "confirm_deposits", month: MONTH, payers: [PAYERS[0]] }, TODAY), { confirmed: 0, skipped: 1, receipt: null });
  assert.deepEqual(everything(db, ["income_overrides"]), { income_overrides: [] });
});

test("undoing leaves an answer that has been changed since, and takes back nothing else", () => {
  const h = household();
  const undo = { action: "undo_confirm_deposits", receipt: h.act({ action: "confirm_deposits", month: MONTH, payers: PAYERS }).receipt };
  setIncomeOverride(h.db, PAYERS[0]!, "recurring"); // by hand, in between
  assert.deepEqual(h.act(undo), { undone: 1 });
  assert.deepEqual(h.answers(), [{ payer: PAYERS[0], kind: "recurring" }]);
  assert.deepEqual(h.act(undo), { undone: 0 }); // twice is no more than once
  assert.deepEqual(h.answers(), [{ payer: PAYERS[0], kind: "recurring" }]);
});

test("an answer given by hand is never undone, even when it says just what was confirmed", () => {
  const h = household();
  const confirm = () => h.act({ action: "confirm_deposits", month: MONTH, payers: PAYERS });
  const undo = (receipt: unknown) => h.act({ action: "undo_confirm_deposits", receipt }).undone;
  // Typed first, so nothing that was confirmed covers it.
  setIncomeOverride(h.db, PAYERS[0]!, "one_off");
  const one = confirm();
  assert.equal(one.confirmed, 1);
  // Typed over, on the merchant's own form, as the same kind that was confirmed.
  changeMerchant(h.db, { key: PAYERS[1], flow: "in", kind: "recurring" });
  assert.deepEqual([undo(one.receipt), h.answers()], [0, CONFIRMED]);
  // Nor by a receipt that was made up, is nearly right, or is from another press.
  h.post(`${MONTH}-06`, 5000, "Example Weaving");
  const two = h.act({ action: "confirm_deposits", month: MONTH, payers: ["example weaving"] });
  const nearly = `${two.receipt.startsWith("A") ? "B" : "A"}${two.receipt.slice(1)}`;
  for (const receipt of ["A".repeat(43), nearly, one.receipt]) assert.equal(undo(receipt), 0);
  assert.equal(h.answers().length, 3);
  assert.deepEqual([undo(two.receipt), h.answers()], [1, CONFIRMED]);
  // Confirmed, undone and confirmed again: the first receipt is not good for the second.
  const three = h.act({ action: "confirm_deposits", month: MONTH, payers: ["example weaving"] });
  assert.deepEqual([undo(two.receipt), undo(three.receipt)], [0, 1]);
});

test("the receipts are added empty to an earlier database, and an answer from before them can't be undone", async () => {
  const path = join(dir, "v16.db");
  const before = (await openAsOf(16, dir))(path);
  assert.ok(!schema(before).some((t) => /receipt|undos/.test(t.name)));
  copyInto(before, seedDemo(after));
  before.prepare("INSERT INTO income_overrides (payer, kind) VALUES (?, 'one_off')").run(PAYERS[0]!);
  const was = everything(before);
  before.close();
  const now = openDb(path);
  assert.deepEqual(everything(now), { ...was, income_override_receipts: [], recurring_undos: [], budget_undos: [] });
  assert.deepEqual(changeNeeds(now, { action: "undo_confirm_deposits", receipt: "A".repeat(43) }, TODAY), { undone: 0 });
  assert.deepEqual(everything(now, ["income_overrides"]).income_overrides, was.income_overrides);
  now.close();
});

test("more deposits than one press can take, or a name too long for it, are answered one at a time", () => {
  const h = household();
  for (let i = 0; i < CONFIRM_MAX - 2; i++) h.post(`${MONTH}-06`, 1000 + i, `Payer ${"abcdefghijklmnopqrstuvwxyz"[i]}`);
  assert.equal(row(h.home(), "deposits")!.button.label, `Confirm ${CONFIRM_MAX} deposits`);
  assert.equal((row(h.home(), "deposits")!.write as { payers: string[] }).payers.length, CONFIRM_MAX);
  h.post(`${MONTH}-06`, 999, "One more");
  const over = row(h.home(), "deposits")!;
  assert.deepEqual([over.button.label, over.button.effect, over.write], [`Answer ${CONFIRM_MAX + 1} deposits`, "Opens Spending, where each one is asked about.", false]);
  const long = household();
  long.post(`${MONTH}-06`, 999, "Long name ".repeat(12));
  assert.deepEqual([row(long.home(), "deposits")!.write, row(long.home(), "deposits")!.button.label], [false, "Answer 3 deposits"]);
});

// ── Charges ──────────────────────────────────────────────────────────────────

test("a charge that looks right leaves the list, only that one, and undoing brings it back; the transaction is never touched", () => {
  const h = household();
  const [before, rows] = [h.home(), everything(h.db)];
  const { joint, alex, sam, plain } = h.charges;
  assert.deepEqual([flagged(before.unusual), before.checked], [[joint, alex, sam], []]);

  assert.deepEqual(h.act({ action: "ack_charge", transaction_id: joint }), { transaction_id: joint, acked: true });
  assert.deepEqual([flagged(h.home().unusual), flagged(h.home().checked), row(h.home(), "unusual")!.count], [[alex, sam], [joint], 2]);
  assert.deepEqual(h.home().checked[0], before.unusual[0]);
  // Again is no error, and no second mark.
  assert.deepEqual(h.act({ action: "ack_charge", transaction_id: joint }), { transaction_id: joint, acked: true });
  assert.deepEqual(h.acks(), [joint]);
  // The same merchant's next one is still brought up.
  const next = h.post(`${MONTH}-13`, -9900, "Sample Bistro", "Dining");
  assert.deepEqual(flagged(h.home().unusual), [next, alex, sam]);
  h.db.prepare("DELETE FROM transactions WHERE id = ?").run(next);
  // Every column of every transaction, and every other table, is what it was.
  assert.deepEqual({ ...everything(h.db), charge_acks: [] }, rows);

  assert.deepEqual(h.act({ action: "unack_charge", transaction_id: joint }), { transaction_id: joint, acked: false });
  assert.deepEqual(h.home(), before);
  assert.deepEqual(everything(h.db), rows);

  // What is not flagged cannot be marked, and what is not marked cannot be unmarked.
  const gone = { status: 409, message: "That charge isn't flagged any more." };
  for (const id of [plain, 999999, 1]) assert.throws(() => h.act({ action: "ack_charge", transaction_id: id }), gone, String(id));
  setRecurringOverride(h.db, "sample bistro", "bill"); // followed as a bill from now on, so no longer out of the ordinary
  assert.throws(() => h.act({ action: "ack_charge", transaction_id: joint }), gone);
  for (const id of [joint, plain, 999999]) assert.throws(() => h.act({ action: "unack_charge", transaction_id: id }), { status: 409, message: "That charge isn't marked as fine." }, String(id));
  assert.deepEqual(h.acks(), []);
});

test("with the last of them checked the row goes, and one from an earlier month can be checked too", () => {
  const h = household();
  for (const id of [h.charges.joint, h.charges.alex, h.charges.sam]) h.act({ action: "ack_charge", transaction_id: id });
  assert.equal(row(h.home(), "unusual"), undefined);
  const past = h.post("2026-11-25", -9500, "Sample Bistro", "Dining");
  assert.deepEqual(flagged(h.home(undefined, "2026-11").unusual), [past]);
  h.act({ action: "ack_charge", transaction_id: past });
  assert.deepEqual([h.home(undefined, "2026-11").unusual, flagged(h.home(undefined, "2026-11").checked)], [[], [past]]);
});

test("pressed in one person's view, it settles only what is theirs", () => {
  const h = household();
  h.post(`${MONTH}-05`, 70000, "Alex Tutoring", null, h.alex);
  const { joint, alex, sam } = h.charges;
  assert.deepEqual(row(h.home("Alex"), "deposits")!.write, { action: "confirm_deposits", month: MONTH, payers: ["alex tutoring"], owner: "Alex" });
  for (const id of [joint, sam]) assert.throws(() => h.act({ action: "ack_charge", transaction_id: id, owner: "Alex" }), { status: 409 });
  assert.equal(h.act({ action: "ack_charge", transaction_id: alex, owner: "alex" }).acked, true);
  h.act({ action: "ack_charge", transaction_id: sam });
  assert.throws(() => h.act({ action: "unack_charge", transaction_id: sam, owner: "Alex" }), { status: 409 });
  assert.deepEqual(h.acks(), [alex, sam]);
  h.act({ action: "unack_charge", transaction_id: alex, owner: "Alex" });
  assert.deepEqual(h.acks(), [sam]);
  // The joint account's deposits are not Alex's to answer from here, nor Alex's Sam's.
  assert.deepEqual(h.act({ action: "confirm_deposits", month: MONTH, payers: [...PAYERS, "alex tutoring"], owner: "Sam" }), { confirmed: 0, skipped: 3, receipt: null });
  assert.equal(h.act({ action: "confirm_deposits", month: MONTH, payers: [...PAYERS, "alex tutoring"], owner: "Alex" }).confirmed, 1);
  for (const owner of ["Mallory", "joint", ""]) assert.throws(() => h.act({ action: "ack_charge", transaction_id: joint, owner }), { status: 404, message: "No one by that name is in the household." });
});

// ── Over HTTP ────────────────────────────────────────────────────────────────

test("POST /api/needs: the same gate as every change, four actions and nothing else, and nothing sent is ever repeated in a refusal", async () => {
  // Seeded as of the day the test runs, because the server goes by the real date.
  const path = seedDemo(after, `${today().slice(0, 7)}-14`);
  const month = today().slice(0, 7);
  const server = await startServer({ port: 0, dbPath: path });
  const port = Number(new URL(server.url).port);
  const raw = (method: string, at: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method, path: at, headers: { ...headers, ...(body !== undefined && { "content-length": String(Buffer.byteLength(body)) }) }, agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("end", () => done({ status: res.statusCode!, body: text }));
      });
      req.on("error", fail).end(body);
    });
  const own = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const post = async (body: unknown, headers: Record<string, string> = own) => { const res = await raw("POST", "/api/needs", headers, typeof body === "string" ? body : JSON.stringify(body)); return { status: res.status, body: JSON.parse(res.body) as any }; };
  const home = async () => (JSON.parse((await raw("GET", `/api/month/${month}`, { host: own.host })).body) as ReturnType<typeof monthOverview>).home;
  const stored = () => { const db = openReadOnly(path); try { return everything(db); } finally { db.close(); } };
  const start = stored();

  try {
    const before = await home();
    const confirm = before.needs.find((x) => x.id === "deposits")!.write as { payers: string[] };
    const charge = before.unusual[0]!.transaction_id;
    assert.deepEqual(confirm.payers, PAYERS);

    // Two presses at once: one of them does it, and the other finds nothing left to do.
    const both = await Promise.all([post(confirm), post(confirm)]);
    assert.deepEqual(both.map((r) => r.status), [200, 200]);
    assert.deepEqual(both.map((r) => r.body.confirmed).sort(), [0, 2]);
    const done = both.find((r) => r.body.confirmed)!.body;
    assert.deepEqual(Object.keys(done), ["confirmed", "skipped", "receipt"]);
    assert.ok(!(await home()).needs.some((x) => x.id === "deposits"));
    assert.ok(!(await raw("GET", `/api/month/${month}`, { host: own.host })).body.includes(done.receipt)); // in that one answer, and in nothing that is read
    assert.deepEqual(await post({ action: "undo_confirm_deposits", receipt: done.receipt }), { status: 200, body: { undone: 2 } });
    assert.deepEqual(await post({ action: "undo_confirm_deposits", receipt: done.receipt }), { status: 200, body: { undone: 0 } });
    assert.deepEqual(await post({ action: "ack_charge", transaction_id: charge }), { status: 200, body: { transaction_id: charge, acked: true } });
    assert.deepEqual((await home()).checked.map((c) => c.transaction_id), [charge]);
    assert.deepEqual(await post({ action: "unack_charge", transaction_id: charge }), { status: 200, body: { transaction_id: charge, acked: false } });
    assert.deepEqual(await home(), before);
    assert.deepEqual(stored(), start);

    const MARK = "Mallory7f3a";
    const many = Array.from({ length: CONFIRM_MAX + 1 }, (_, i) => `${MARK} ${i}`);
    const ok = { action: "confirm_deposits", month, payers: PAYERS };
    const said = new Set<string>();
    const refused: [unknown, number][] = [
      [{}, 400], [{ action: MARK }, 400], [{ action: "constructor" }, 400], [{ action: "__proto__" }, 400], [{ action: ["ack_charge"], transaction_id: charge }, 400], [{ action: null }, 400], [{ action: "delete", transaction_id: charge }, 400],
      [{ ...ok, [MARK]: 1 }, 400], [{ ...ok, kind: "recurring" }, 400], [{ ...ok, transaction_id: charge }, 400], [{ action: "ack_charge", transaction_id: charge, note: MARK }, 400], [{ action: "undo_confirm_deposits", receipt: done.receipt, month }, 400],
      [{ ...ok, month: MARK }, 400], [{ ...ok, month: "2026-13" }, 400], [{ ...ok, month: 202612 }, 400], [{ action: "confirm_deposits", payers: PAYERS }, 400],
      [{ ...ok, payers: many }, 400], [{ ...ok, payers: [] }, 400], [{ ...ok, payers: MARK }, 400], [{ ...ok, payers: [1] }, 400], [{ ...ok, payers: [PAYERS[0], null] }, 400], [{ ...ok, payers: [""] }, 400], [{ ...ok, payers: [MARK + "x".repeat(CONFIRM_MAX_KEY)] }, 400], [{ ...ok, payers: { 0: PAYERS[0], length: 1 } }, 400], [{ action: "confirm_deposits", month }, 400],
      [{ ...ok, owner: MARK }, 404], [{ ...ok, owner: 5 }, 400], [{ ...ok, owner: null }, 400],
      ...[undefined, null, "", 5, MARK, [done.receipt], { receipt: done.receipt }, done.receipt.slice(1), `${done.receipt}${MARK}`].map((receipt): [unknown, number] => [{ action: "undo_confirm_deposits", receipt }, 400]),
      [{ action: "undo_confirm_deposits", changed: CONFIRMED }, 400], [{ action: "undo_confirm_deposits", receipt: done.receipt, changed: CONFIRMED }, 400],
      ...["ack_charge", "unack_charge"].flatMap((action): [unknown, number][] => [[{ action }, 400], ...[String(charge), 0, -1, 1.5, 1e300, null, true, [charge], { id: charge }, `${charge} OR 1=1`].map((transaction_id): [unknown, number] => [{ action, transaction_id }, 400]), [{ action, transaction_id: 99999999 }, 409], [{ action, transaction_id: 1 }, 409], [{ action, transaction_id: charge, owner: MARK }, 404]]),
      [`{"action": "${MARK}"`, 400], [`["${MARK}"]`, 400], ["null", 400], ["", 400], [{ ...ok, pad: MARK + "x".repeat(200_000) }, 413],
    ];
    for (const [body, status] of refused) {
      const res = await post(body);
      assert.equal(res.status, status, JSON.stringify(body).slice(0, 120));
      assert.deepEqual(Object.keys(res.body), ["error"]);
      assert.ok(!JSON.stringify(res.body).includes("Mallory"), JSON.stringify(res.body));
      said.add(res.body.error);
    }
    assert.ok(said.size <= 14, [...said].join("\n"));

    // Who may ask, and how.
    const change = JSON.stringify({ action: "ack_charge", transaction_id: charge });
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1.evil.example"]) assert.equal((await raw("POST", "/api/needs", { ...own, host }, change)).status, 403, host);
    for (const origin of ["https://evil.example", "null", "http://127.0.0.1:1", `http://localhost:${port}`]) assert.equal((await post(change, { ...own, origin })).status, 403, origin);
    for (const site of ["cross-site", "same-site"]) assert.equal((await post(change, { host: own.host, "content-type": "application/json", "sec-fetch-site": site })).status, 403, site);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) assert.equal((await post(change, { ...own, "content-type": type })).status, 415, type);
    assert.equal((await post(change, { host: own.host, origin: own.origin })).status, 415);
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) assert.equal((await raw(method, `/api/needs?action=ack_charge&transaction_id=${charge}`, own, method === "GET" || method === "HEAD" ? undefined : change)).status, 405, method);
    for (const at of ["/api/needs/", "/api/needs/ack_charge"]) assert.equal((await raw("POST", at, own, change)).status, 404, at);

    assert.deepEqual(stored(), start);
  } finally {
    await server.close();
  }
});

test("the demo's own deposits and charges can be settled and unsettled, and Bank sync is not touched", () => {
  const db = openDb(seedDemo(after));
  const start = everything(db);
  const home = () => monthOverview(db, MONTH, DEMO_TODAY).home;
  const before = home();
  const { receipt } = changeNeeds(db, { ...before.needs.find((x) => x.id === "deposits")!.write as object }, DEMO_TODAY) as { receipt: string };
  assert.deepEqual(everything(db, ["income_overrides"]).income_overrides!.filter((o) => PAYERS.includes(o.payer as string)), CONFIRMED);
  for (const c of before.unusual) changeNeeds(db, { action: "ack_charge", transaction_id: c.transaction_id }, DEMO_TODAY);
  assert.deepEqual(home().needs.map((x) => x.id), ["stub", "stale"]);
  assert.deepEqual(Object.keys(start).filter((t) => JSON.stringify(everything(db, [t])[t]) !== JSON.stringify(start[t])), ["charge_acks", "income_override_receipts", "income_overrides"]);
  changeNeeds(db, { action: "undo_confirm_deposits", receipt }, DEMO_TODAY);
  for (const c of before.unusual) changeNeeds(db, { action: "unack_charge", transaction_id: c.transaction_id }, DEMO_TODAY);
  assert.deepEqual(home(), before);
  assert.deepEqual(everything(db), start);
  // "Usually" is worked out from everything the merchant charged, marked as fine or not.
  assert.ok(addMonths(MONTH, -1) in Object.fromEntries((start.transactions as { posted_on: string }[]).map((t) => [t.posted_on.slice(0, 7), 1])));
  db.close();
});

// ── The assistant's way in ───────────────────────────────────────────────────

test("the MCP server has the same eleven tools, and its handle cannot settle anything", async () => {
  const h = household();
  h.act({ action: "ack_charge", transaction_id: h.charges.joint });
  h.db.close();
  const ro = openReadOnly(h.path);
  const start = everything(ro);
  const writes = [`INSERT INTO charge_acks (transaction_id) VALUES (${h.charges.alex})`, "UPDATE charge_acks SET acked_at = ''", "DELETE FROM charge_acks", "DROP TABLE charge_acks", "INSERT INTO income_overrides (payer, kind) VALUES ('example studio', 'one_off')"];
  for (const sql of writes) assert.throws(() => ro.exec(sql), /readonly/, sql);
  for (const body of [{ action: "ack_charge", transaction_id: h.charges.alex }, { action: "unack_charge", transaction_id: h.charges.joint }, { action: "confirm_deposits", month: MONTH, payers: PAYERS }]) assert.throws(() => changeNeeds(ro, body, TODAY), /readonly/, body.action);

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/mcp.ts")], env: { ...process.env, FIN_DB: h.path } as Record<string, string> }));
  try {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
      "cashflow", "describe_schema", "income_summary", "list_accounts", "list_transactions", "net_worth", "net_worth_history", "portfolio_allocation", "query", "spending_breakdown", "sync_status",
    ]);
    for (const sql of writes) assert.equal(((await client.callTool({ name: "query", arguments: { sql } })) as { isError?: boolean }).isError, true, sql);
  } finally {
    await client.close();
  }
  assert.deepEqual(everything(ro), start);
  ro.close();
});
