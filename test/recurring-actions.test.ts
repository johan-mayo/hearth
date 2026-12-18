// What can be changed on the Recurring list (src/recurring-actions.ts), each action with its way back, and the
// address it is asked for at. Made-up households in throwaway databases.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Db, openDb, openReadOnly } from "../src/db.ts";
import { removePerson, updateAccount, updatePerson } from "../src/ledger.ts";
import { today } from "../src/money.ts";
import { changeRecurring } from "../src/recurring-actions.ts";
import { type RecurringEntry, recurringList } from "../src/recurring.ts";
import { startServer } from "../src/server.ts";
import { seedDemo } from "./helpers/demo.ts";
import { everything } from "./helpers/older.ts";
import { renewals } from "./helpers/renewals.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-renewals-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14";
let n = 0;

/** The household, with two things that renew on record: rent from the joint account and Samplecast on Alex's card. */
function household() {
  const h = renewals(join(dir, `h${n++}.db`));
  h.monthly(1, 1500, "Sample Rent", "Housing");
  h.monthly(20, 12, "Samplecast", "Streaming", h.alex);
  const act = (action: string, fields: Record<string, unknown> = {}, day = TODAY) => changeRecurring(h.db, { action, ...fields }, day);
  /** Undoes what `done` is the answer to. */
  const back = (done: { id: number; receipt: string | null }, day = TODAY) => act("undo", { id: done.id, receipt: done.receipt }, day);
  const rows = () => everything(h.db, ["recurring_items"]).recurring_items as Record<string, unknown>[];
  const row = (id: number) => rows().find((r) => r.id === id)!;
  const others = () => { const all = everything(h.db); delete all.recurring_items; delete all.recurring_nudges; delete all.recurring_undos; return all; };
  const names = (who?: string) => { const l = recurringList(h.db, TODAY, who); return [l.bill.items, l.subscription.items, l.suggestions].map((list) => list.map((i) => i.name)); };
  return { ...h, act, back, rows, row, others, names };
}
const refused = (status: number, message?: RegExp) => (err: unknown) => {
  const { status: got, message: said } = err as { status: number; message: string };
  assert.equal(got, status, said);
  if (message) assert.match(said, message);
  return true;
};
const pick = <K extends keyof RecurringEntry>(item: RecurringEntry | null, ...keys: K[]) => keys.map((k) => item![k]);

// ── Suggestions ──────────────────────────────────────────────────────────────

test("confirming a suggestion puts it on the list as it was suggested, turning one down keeps it off, and undoing either leaves nothing behind", () => {
  const h = household();
  const [start, rest] = [h.rows(), h.others()];
  assert.deepEqual(h.names(), [[], [], ["Sample Rent", "Samplecast"]]);

  const rent = h.act("confirm", { merchant: "sample rent" });
  assert.deepEqual(pick(rent.item, "name", "section", "amount_cents", "cadence", "next_charge_on", "owner", "owner_set", "category", "status", "origin"), ["Sample Rent", "bill", 150000, "monthly", "2026-12-01", "joint", false, "Housing", "active", "detected"]);
  const samplecast = h.act("confirm", { merchant: "samplecast", section: "bill" });
  assert.deepEqual(pick(samplecast.item, "section", "next_charge_on", "owner", "owner_set"), ["bill", "2026-12-20", "Alex", false]);
  // Nothing is taken for changed until somebody changes it.
  assert.deepEqual(h.rows().map((r) => r.updated_at), [null, null]);
  assert.deepEqual(h.names(), [["Sample Rent", "Samplecast"], [], []]);
  for (const merchant of ["samplecast", "sample rent", "nobody"]) assert.throws(() => h.act("confirm", { merchant }), refused(409));

  for (const done of [rent, samplecast]) assert.deepEqual(h.back(done), { id: done.id, item: null, receipt: null });
  assert.deepEqual(h.rows(), start);

  const off = h.act("dismiss", { merchant: "samplecast" });
  assert.equal(off.item, null);
  assert.deepEqual(h.names(), [[], [], ["Sample Rent"]]);
  h.back(off);
  assert.deepEqual(h.names(), [[], [], ["Sample Rent", "Samplecast"]]);
  assert.deepEqual(h.rows(), start);
  assert.deepEqual(h.others(), rest);
});

test("what has been changed since it was confirmed is not undone along with it", () => {
  const h = household();
  const confirmed = h.act("confirm", { merchant: "samplecast" });
  const { id } = confirmed;
  h.act("move", { id, section: "bill" });
  assert.throws(() => h.back(confirmed), refused(409, /can't be undone/));
  const removed = h.act("remove", { id });
  h.back(removed);
  assert.deepEqual(h.names()[0], ["Samplecast"]);
  for (const done of [confirmed, removed]) assert.throws(() => h.back(done), refused(409));
  assert.throws(() => h.back({ ...removed, id: 999 }), refused(404));
});

// ── By hand ──────────────────────────────────────────────────────────────────

test("one added by hand is in the section its category and amount say, unless one was picked, and finds its charges by name", () => {
  const h = household();
  const gym = h.act("add", { name: "  Pixelbox   Gym 00441234 ", amount_cents: 4500, cadence: "monthly", next_charge_on: "2026-12-28" });
  // The name is kept on one line, and what could be part of an account number is not kept at all.
  assert.deepEqual(pick(gym.item, "name", "section", "owner", "account", "category", "next_charge_on", "origin", "merchant"), ["Pixelbox Gym", "subscription", null, null, null, "2026-12-28", "manual", null]);
  assert.ok(!JSON.stringify(h.rows()).includes("1234"));
  const insurance = h.act("add", { name: "Sampleview", amount_cents: 64000, cadence: "yearly", account_id: h.sam, category: "Insurance" });
  assert.deepEqual(pick(insurance.item, "section", "owner", "owner_set", "next_charge_on", "monthly_cents", "yearly_cents"), ["bill", "Sam", false, null, 5333, 64000]);
  assert.equal(h.act("add", { name: "Club", amount_cents: 40000, cadence: "yearly" }).item!.section, "bill");
  assert.equal(h.act("add", { name: "Club Two", amount_cents: 40000, cadence: "yearly", section: "subscription", owner: "sam" }).item!.owner, "Sam");
  const samplecast = h.act("add", { name: "SAMPLECAST", amount_cents: 1200, cadence: "monthly" });
  assert.deepEqual(pick(samplecast.item, "merchant", "next_charge_on", "last_charge"), ["samplecast", "2026-12-20", { posted_on: "2026-11-20", amount_cents: 1200 }]);
  assert.deepEqual(h.names()[2], ["Sample Rent"]);
});

test("nothing is on the list twice for the same charges, and adding what was turned down takes that back", () => {
  const h = household();
  const first = h.act("add", { name: "Samplecast", amount_cents: 1200, cadence: "monthly", account_id: h.alex });
  const again = { name: "samplecast", amount_cents: 1200, cadence: "monthly" };
  assert.throws(() => h.act("add", again), refused(409, /on the list already/));
  assert.throws(() => h.act("add", { ...again, account_id: h.alex }), refused(409));
  const second = h.act("add", { ...again, account_id: h.sam });
  assert.throws(() => h.act("edit", { id: second.id, account_id: h.alex }), refused(409));
  assert.throws(() => h.act("edit", { id: second.id, account_id: null }), refused(409));
  assert.equal(h.rows().length, 2);
  // Added by hand and taken off: the row goes, and Hearth may suggest it again.
  h.act("remove", { id: second.id });
  h.act("remove", { id: first.id });
  assert.deepEqual(h.rows(), []);
  assert.ok(h.names()[2]!.includes("Samplecast"));

  h.act("dismiss", { merchant: "samplecast" });
  const back = h.act("add", { ...again, account_id: h.alex });
  assert.equal(h.rows().length, 1);
  assert.equal(back.item!.status, "active");
  // It was turned down once, so taking it off turns it down again.
  h.act("remove", { id: back.id });
  assert.deepEqual([h.rows()[0]!.status, h.names()], ["dismissed", [[], [], ["Sample Rent"]]]);
});

test("any detail can be changed, only what was sent is, and a new name does not lose its charges", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  const other = h.act("confirm", { merchant: "sample rent" });
  const [was, rent, rest] = [h.row(id), h.row(other.id), h.others()];
  const changes: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ name: "Samplecast for two" }, { name: "Samplecast for two" }],
    [{ amount_cents: 1599 }, { amount_cents: 1599 }],
    [{ category: null }, { category: null }],
    [{ category: " Video " }, { category: "Video" }],
    [{ section: "bill" }, { section: "bill" }],
    [{ owner: "JOINT" }, { owner: "joint", owner_set: 1 }],
    [{ owner: null }, { owner: null, owner_set: 0 }],
    [{ next_charge_on: "2026-12-22" }, { next_charge_on: "2026-12-22", charged_through: "2026-11-20" }],
    // By the year from now on: a year after the last one.
    [{ cadence: "yearly" }, { cadence: "yearly", next_charge_on: "2027-11-20", charged_through: "2026-11-20" }],
    [{ cadence: "weekly", next_charge_on: "2026-12-15" }, { cadence: "weekly", next_charge_on: "2026-12-15" }],
    [{ next_charge_on: null }, { next_charge_on: null }],
    [{ account_id: h.sam }, { account_id: h.sam, charged_through: "2026-11-20" }],
  ];
  let expected = was;
  for (const [sent, now] of changes) {
    const { item } = h.act("edit", { id, ...sent });
    assert.equal(item!.id, id);
    const row = h.row(id);
    assert.notEqual(row.updated_at, null);
    expected = { ...expected, ...now, updated_at: row.updated_at };
    assert.deepEqual(row, expected, JSON.stringify(sent));
  }
  assert.deepEqual([h.row(other.id), h.others()], [rent, rest]);
  assert.throws(() => h.act("edit", { id }), refused(400, /what is to be changed/));
  // One added before it had charges takes the merchant it is found under, whichever of its names that is.
  const gym = h.act("add", { name: "Pixelbox Gym", amount_cents: 4500, cadence: "monthly" });
  h.charge("2026-12-03", 45, "PIXELBOX GYM #22", null, h.joint);
  assert.deepEqual(pick(h.act("edit", { id: gym.id, name: "The gym" }).item, "name", "merchant", "next_charge_on"), ["The gym", "pixelbox gym", "2027-01-03"]);
});

test("moving an item changes its section and nothing else, anywhere", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.act("confirm", { merchant: "sample rent" });
  const [was, all, rest] = [h.row(id), h.rows(), h.others()];
  const before = recurringList(h.db, TODAY);
  assert.equal(h.act("move", { id, section: "bill" }).item!.section, "bill");
  assert.deepEqual(h.rows(), all.map((r) => (r.id === id ? { ...was, section: "bill", updated_at: h.row(id).updated_at } : r)));
  // What is said about the merchant elsewhere, and every transaction, is as it was.
  assert.deepEqual(h.others(), rest);
  const moved = recurringList(h.db, TODAY);
  assert.deepEqual(moved.totals, before.totals);
  assert.equal(moved.bill.monthly_cents, before.bill.monthly_cents + 1200);
  h.act("move", { id, section: "subscription" });
  assert.deepEqual(recurringList(h.db, TODAY), before);
});

// ── Whose it is, and whose view it is in ─────────────────────────────────────

test("an item follows its account's owner until somebody says whose it is, and follows it again when asked", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  assert.deepEqual(pick(h.act("set_owner", { id, owner: "sam" }).item, "owner", "owner_set"), ["Sam", true]);
  updateAccount(h.db, h.alex, { owner: "joint" });
  assert.equal(recurringList(h.db, TODAY).subscription.items[0]!.owner, "Sam");
  assert.deepEqual(pick(h.act("set_owner", { id, owner: null }).item, "owner", "owner_set"), ["joint", false]);
  assert.equal(h.row(id).owner, null);
  for (const owner of ["Robin", "", 3, {}, undefined]) assert.throws(() => h.act("set_owner", { id, owner }), refused(400, /someone in the household/));
});

test("a person's view holds what is theirs and what is joint, suggestions too, and its totals are of that", () => {
  const h = household();
  h.monthly(5, 9, "Sam Reads", "Books", h.sam);
  assert.deepEqual([h.names("Alex")[2], h.names("Sam")[2]], [["Sample Rent", "Samplecast"], ["Sample Rent", "Sam Reads"]]);
  const { id } = h.act("confirm", { merchant: "samplecast" });
  for (const merchant of ["sample rent", "sam reads"]) h.act("confirm", { merchant });
  assert.deepEqual(h.names("Alex"), [["Sample Rent"], ["Samplecast"], []]);
  assert.deepEqual(h.names("Sam"), [["Sample Rent"], ["Sam Reads"], []]);
  h.act("set_owner", { id, owner: "Sam" });
  assert.deepEqual(h.names("Alex"), [["Sample Rent"], [], []]);
  assert.deepEqual(h.names("Sam")[1]!.sort(), ["Sam Reads", "Samplecast"]);
  assert.deepEqual([recurringList(h.db, TODAY, "Alex").totals.monthly_cents, recurringList(h.db, TODAY, "Sam").totals.monthly_cents, recurringList(h.db, TODAY).totals.monthly_cents], [150000, 152100, 152100]);
});

// ── Pausing, cancelling and taking off ───────────────────────────────────────

test("pausing and cancelling take an item out of the totals and keep it on the list, and both can be taken back", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  const total = () => recurringList(h.db, TODAY).totals.monthly_cents;
  assert.equal(h.act("pause", { id }).item!.status, "paused");
  assert.deepEqual([total(), h.names()[1]], [0, ["Samplecast"]]);
  assert.throws(() => h.act("pause", { id }), refused(409));
  assert.throws(() => h.act("uncancel", { id }), refused(409));
  // Cancelled while it was paused, and back to paused again.
  const cancelled = h.act("cancel", { id });
  assert.deepEqual(pick(cancelled.item, "status", "cancelled_on"), ["cancelled", TODAY]);
  assert.throws(() => h.act("cancel", { id }), refused(409));
  assert.throws(() => h.act("resume", { id }), refused(409));
  assert.deepEqual(pick(h.back(cancelled).item, "status", "cancelled_on"), ["paused", null]);
  assert.deepEqual(pick(h.act("resume", { id }).item, "status", "next_charge_on"), ["active", "2026-12-20"]);
  assert.equal(total(), 1200);
  assert.throws(() => h.act("resume", { id }), refused(409));
  h.act("cancel", { id });
  assert.equal(h.act("uncancel", { id }).item!.status, "active");
});

test("started again after some months, an item is next due from now on and is not said to have been missed", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.act("pause", { id });
  h.db.prepare("UPDATE recurring_items SET updated_at = '2026-12-14 10:00:00' WHERE id = ?").run(id);
  assert.deepEqual(pick(h.act("resume", { id }, "2027-04-25").item, "next_charge_on", "not_seen_since"), ["2027-05-20", null]);
  h.act("cancel", { id }, "2027-05-01");
  assert.deepEqual(pick(h.act("uncancel", { id }, "2027-09-20").item, "next_charge_on", "not_seen_since"), ["2027-09-20", null]);
  // One that was late before it was paused is still late: pausing does not settle that.
  const rent = h.act("confirm", { merchant: "sample rent" }, TODAY).id;
  h.act("pause", { id: rent });
  assert.deepEqual(pick(h.act("resume", { id: rent }).item, "next_charge_on", "not_seen_since"), ["2026-12-01", "2026-12-01"]);
});

test("taking off one that Hearth found turns it down, and undoing puts it back as it was", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  for (const [before, status] of [[() => undefined, "active"], [() => h.act("pause", { id }), "paused"], [() => h.act("cancel", { id }), "cancelled"]] as const) {
    before();
    const was = h.row(id);
    const removed = h.act("remove", { id });
    assert.equal(removed.item, null);
    assert.deepEqual(h.names(), [[], [], ["Sample Rent"]]);
    for (const action of ["pause", "remove", "cancel", "move", "edit", "set_owner"]) assert.throws(() => h.act(action, { id, ...(action === "edit" && { amount_cents: 5 }) }), refused(404));
    // It comes back as what it was, and nothing sent can say otherwise.
    assert.throws(() => h.act("undo", { id, receipt: removed.receipt, status: "active" }), refused(400));
    assert.equal(h.back(removed).item!.status, status);
    assert.deepEqual(h.row(id), was);
  }
  // Nor beside another that has been added for the same charges since.
  const removed = h.act("remove", { id });
  h.act("add", { name: "Samplecast", amount_cents: 1200, cadence: "monthly" });
  const now = h.rows();
  assert.throws(() => h.back(removed), refused(409, /on the list already/));
  assert.deepEqual(h.rows(), now);
});

// ── Undoing ──────────────────────────────────────────────────────────────────

test("every change there is can be undone to the row as it was, once, and only with its own receipt", () => {
  const seen = new Set<string>();
  const FIRST: Record<string, string[]> = { resume: ["pause"], uncancel: ["pause", "cancel"], remove: ["cancel"] };
  const changes: [string, object][] = [
    ["edit", { amount_cents: 1599, cadence: "yearly", name: "Samplecast for two", owner: null, account_id: null, category: null }], ["move", { section: "bill" }], ["set_owner", { owner: "Alex" }],
    ["pause", {}], ["resume", {}], ["cancel", {}], ["uncancel", {}], ["remove", {}],
  ];
  for (const [action, fields] of changes) {
    const h = household();
    const all = () => everything(h.db, ["recurring_items", "recurring_nudges"]);
    const { id } = h.act("confirm", { merchant: "samplecast" });
    const other = h.act("confirm", { merchant: "sample rent" });
    h.act("edit", { id, owner: "Sam", category: "Video" });
    for (const first of FIRST[action] ?? []) h.act(first, { id });
    const was = all();
    const done = h.act(action, { id, ...fields });
    assert.match(done.receipt!, /^[\w-]{43}$/);
    for (const receipt of [done.receipt!, other.receipt!]) { assert.ok(!seen.has(receipt)); seen.add(receipt); }
    const now = all();
    assert.notDeepEqual(now, was, action);

    // Made up, another item's, one character out, and its own for another item.
    const nearly = `${done.receipt!.startsWith("A") ? "B" : "A"}${done.receipt!.slice(1)}`;
    for (const [of, receipt] of [[id, "A".repeat(43)], [id, other.receipt], [id, nearly], [other.id, done.receipt]] as const) assert.throws(() => h.act("undo", { id: of, receipt }), refused(409), action);
    for (const receipt of [undefined, null, "", done.receipt!.slice(1), `${done.receipt}=`, [done.receipt], 5]) assert.throws(() => h.act("undo", { id, receipt }), refused(400), action);
    assert.deepEqual(all(), now, action);

    assert.equal(h.back(done).receipt, null);
    assert.deepEqual(all(), was, action);
    assert.throws(() => h.back(done), refused(409), action);
    assert.deepEqual(all(), was, action);
  }
});

test("an undo from before a newer change does nothing, whichever way round and even if the two came to the same", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  const first = h.act("edit", { id, amount_cents: 1599 });
  const typed = h.act("edit", { id, amount_cents: 1599 }); // on another device, by hand
  assert.throws(() => h.back(first), refused(409, /can't be undone/));
  assert.equal(h.row(id).amount_cents, 1599);
  // Taking back the newer one does not make the older one good again.
  h.back(typed);
  assert.throws(() => h.back(first), refused(409));
  assert.equal(h.row(id).amount_cents, 1599);
});

test("an undo never reaches another item that was given the same id", () => {
  const h = household();
  const gym = h.act("add", { name: "Pixelbox Gym", amount_cents: 4500, cadence: "monthly" });
  assert.equal(h.act("remove", { id: gym.id }).receipt, null); // added by hand, so it is gone altogether
  const club = h.act("add", { name: "Example Club", amount_cents: 900, cadence: "monthly" });
  assert.equal(club.id, gym.id);
  assert.throws(() => h.back(gym), refused(409));
  assert.equal(h.row(club.id).name, "Example Club");
});

test("adding what was turned down, and undoing that, leaves it turned down", () => {
  const h = household();
  h.act("dismiss", { merchant: "samplecast" });
  const was = h.rows();
  const added = h.act("add", { name: "Samplecast", amount_cents: 1200, cadence: "monthly", account_id: h.alex });
  assert.equal(h.back(added).item, null);
  assert.deepEqual([h.rows(), h.names()], [was, [[], [], ["Sample Rent"]]]);
});

test("an undo that would bring back one that gave way is refused once its id is another item's", () => {
  const h = household();
  const gym = h.act("add", { name: "Samplecast", amount_cents: 1200, cadence: "monthly", account_id: h.sam });
  h.charge("2026-12-02", 12, "Samplecast", "Streaming", h.joint);
  h.db.prepare("INSERT INTO recurring_items (name, merchant, section, amount_cents, cadence, account_id, status, origin) VALUES ('Samplecast', 'samplecast', 'subscription', 1200, 'monthly', ?, 'dismissed', 'detected')").run(h.alex);
  const was = h.rows();
  const moved = h.act("edit", { id: gym.id, account_id: h.alex });
  assert.equal(h.rows().length, 1);
  const club = h.act("add", { name: "Example Club", amount_cents: 900, cadence: "monthly" });
  assert.equal(club.id, was[1]!.id);
  const now = h.rows();
  assert.throws(() => h.back(moved), refused(409, /can't be undone/));
  assert.deepEqual(h.rows(), now);
  // With the id free, both are back.
  h.act("remove", { id: club.id });
  h.back(moved);
  assert.deepEqual(h.rows(), was);
});

test("once somebody is renamed or taken out of the household, no undo brings the old name back", () => {
  const h = household();
  const { id } = h.act("confirm", { merchant: "samplecast" });
  h.act("set_owner", { id, owner: "Sam" });
  let moved = h.act("move", { id, section: "bill" });
  updatePerson(h.db, h.samId, { name: "Robin", birthYear: null, relationship: "partner" });
  assert.throws(() => h.back(moved), refused(409));
  assert.equal(h.row(id).owner, "Robin");
  moved = h.act("move", { id, section: "subscription" });
  updateAccount(h.db, h.sam, { owner: "joint" });
  removePerson(h.db, h.samId);
  assert.throws(() => h.back(moved), refused(409));
  assert.equal(h.row(id).owner, null);
});

// ── Over HTTP ────────────────────────────────────────────────────────────────

test("/api/recurring: the same gate as every change, its own fields for each action, and nothing sent is ever repeated in a refusal", async () => {
  const path = seedDemo(after, `${today().slice(0, 7)}-14`);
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
  const post = async (body: unknown, headers: Record<string, string> = own) => { const res = await raw("POST", "/api/recurring", headers, typeof body === "string" ? body : JSON.stringify(body)); return { status: res.status, body: JSON.parse(res.body) as any }; };
  const list = async (query = "") => { const res = await raw("GET", `/api/recurring${query}`, { host: own.host }); return { status: res.status, body: JSON.parse(res.body) as ReturnType<typeof recurringList> & { error?: string } }; };
  const stored = () => { const db: Db = openReadOnly(path); try { return everything(db); } finally { db.close(); } };

  try {
    const empty = stored();
    const before = (await list()).body;
    assert.deepEqual([before.bill.items, before.subscription.items, before.totals, before.viewing], [[], [], { monthly_cents: 0, yearly_cents: 0 }, null]);
    assert.ok(before.suggestions.length >= 14);
    const merchant = before.suggestions[0]!.merchant;
    // Two presses at once: one of them does it.
    const both = await Promise.all([post({ action: "confirm", merchant }), post({ action: "confirm", merchant })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const { id, item, receipt } = both.find((r) => r.status === 200)!.body;
    assert.equal(item.merchant, merchant);
    // The receipt is in that one answer, and in nothing that is read.
    assert.ok(!(await raw("GET", "/api/recurring", { host: own.host })).body.includes(receipt));
    assert.deepEqual((await post({ action: "undo", id, receipt })).body, { id, item: null, receipt: null });
    assert.deepEqual([(await list()).body, stored()], [before, empty]);
    // Narrowed to a person, in whatever capitals; a name nobody has is not repeated.
    const alex = (await list("?who=aLeX")).body;
    assert.equal(alex.viewing, "Alex");
    assert.ok(alex.suggestions.length < before.suggestions.length && alex.suggestions.every((s) => ["Alex", "joint"].includes(s.owner)));
    assert.deepEqual(await list("?who=Mallory7f3a"), { status: 404, body: { error: "No one by that name is in the household." } as any });

    const kept = (await post({ action: "confirm", merchant })).body.id as number;
    const start = stored();
    const MARK = "Mallory7f3a";
    const NOBODYS = `${MARK}${"_".repeat(32)}`;
    const added = { action: "add", name: MARK, amount_cents: 1000, cadence: "monthly" };
    const edited = (fields: object) => ({ action: "edit", id: kept, ...fields });
    const bad: [unknown, number][] = [
      [{}, 400], [{ action: MARK }, 400], [{ action: "constructor" }, 400], [{ action: "__proto__" }, 400], [{ action: ["pause"], id: kept }, 400], [{ action: null }, 400],
      // A field of another action's, one of the table's, or one nobody knows.
      [{ ...added, id: kept }, 400], [{ ...added, status: "active" }, 400], [{ ...added, origin: "detected" }, 400], [{ ...added, merchant: MARK }, 400], [{ ...added, owner_set: 1 }, 400], [{ ...added, [MARK]: 1 }, 400],
      [edited({ amount_cents: 5, updated_at: null }), 400], [edited({ status: "paused" }), 400], [{ action: "pause", id: kept, note: MARK }, 400], [{ action: "move", id: kept, section: "bill", merchant }, 400], [{ action: "confirm", merchant, amount_cents: 1 }, 400], [{ action: "undo", id: kept, receipt: NOBODYS, status: "active" }, 400],
      [{ action: "add", name: MARK }, 400], [{ action: "add", amount_cents: 5, cadence: "monthly" }, 400], [{ action: "add", name: MARK, amount_cents: 5 }, 400],
      ...["", "   ", "1234567", "x".repeat(61), MARK.repeat(60), "a\u202eb", "a\u0007b", 5, null, [MARK], { [MARK]: 1 }].map((name): [unknown, number] => [{ ...added, name }, 400]),
      ...[0, -5, 1.5, 100_000_001, 1e300, "1000", MARK, null, [5]].flatMap((amount_cents): [unknown, number][] => [[{ ...added, amount_cents }, 400], [edited({ amount_cents }), 400]]),
      ...[MARK, "daily", "", 5, null, ["monthly"]].flatMap((cadence): [unknown, number][] => [[{ ...added, cadence }, 400], [edited({ cadence }), 400]]),
      ...[MARK, "2026-02-30", "2026-13-01", "01/02/2026", "1999-01-01", "2999-01-01", "", 20261201, {}].flatMap((next_charge_on): [unknown, number][] => [[{ ...added, next_charge_on }, 400], [edited({ next_charge_on }), 400]]),
      ...[999, 0, -1, 1.5, "1", MARK, [1], true].flatMap((account_id): [unknown, number][] => [[{ ...added, account_id }, 400], [edited({ account_id }), 400]]),
      ...[MARK, "", 5, ["joint"], { joint: 1 }].flatMap((owner): [unknown, number][] => [[{ ...added, owner }, 400], [{ action: "set_owner", id: kept, owner }, 400]]),
      ...["", MARK.repeat(5), "Transfer", 5, "a\u202eb"].map((category): [unknown, number] => [{ ...added, category }, 400]),
      ...[MARK, "adhoc", "", null, 5, undefined].flatMap((section): [unknown, number][] => [[{ action: "move", id: kept, section }, 400], ...(section === undefined ? [] : [[{ ...added, section }, 400] as [unknown, number]])]),
      ...["edit", "move", "set_owner", "pause", "resume", "cancel", "uncancel", "remove", "undo", "accept_price", "keep_price", "nudge_still_using", "nudge_snooze"].flatMap((action) => {
        const rest = { edit: { amount_cents: 5 }, move: { section: "bill" }, set_owner: { owner: null }, undo: { receipt: NOBODYS }, accept_price: { amount_cents: 5 }, keep_price: { amount_cents: 5 }, nudge_still_using: { kinds: ["unused"] }, nudge_snooze: { kinds: ["unused"] } }[action];
        return [...[undefined, String(kept), 0, -1, 1.5, 1e300, null, true, [kept], `${kept} OR 1=1`].map((id): [unknown, number] => [{ action, ...rest, id }, 400]), [{ action, ...rest, id: 999999 }, 404] as [unknown, number]];
      }),
      ...["confirm", "dismiss"].flatMap((action): [unknown, number][] => [[{ action }, 400], [{ action, merchant: 5 }, 400], [{ action, merchant: "" }, 400], [{ action, merchant: MARK.repeat(50) }, 400], [{ action, merchant: MARK }, 409], [{ action, merchant }, 409]]),
      [{ action: "confirm", merchant, section: MARK }, 400], [{ action: "undo", id: kept }, 400], [{ action: "undo", id: kept, receipt: MARK }, 400], [{ action: "undo", id: kept, receipt: [NOBODYS] }, 400], [{ action: "undo", id: kept, receipt: NOBODYS }, 409], [{ action: "undo", id: kept, receipt: NOBODYS, amount_cents: 5 }, 400], [{ action: "undo", id: kept, of: "confirm" }, 400], [{ action: "resume", id: kept }, 409], [{ action: "uncancel", id: kept, status: "paused" }, 400],
      ...["accept_price", "keep_price"].flatMap((action): [unknown, number][] => [[{ action, id: kept }, 400], [{ action, id: kept, amount_cents: MARK }, 400], [{ action, id: kept, amount_cents: 99999 }, 409], [{ action, id: kept, amount_cents: 5, kinds: ["unused"] }, 400]]),
      ...["nudge_still_using", "nudge_snooze"].flatMap((action): [unknown, number][] => [undefined, [], MARK, [MARK], ["price_change"], ["unused", "duplicate", "unused"], { 0: "unused", length: 1 }, [["unused"]]].map((kinds): [unknown, number] => [{ action, id: kept, kinds }, 400])),
      [`{"action": "${MARK}"`, 400], [`["${MARK}"]`, 400], ["null", 400], ["", 400], [{ ...added, pad: MARK + "x".repeat(200_000) }, 413],
    ];
    for (const [body, status] of bad) {
      const res = await post(body);
      const about = `${JSON.stringify(body).slice(0, 140)}: ${JSON.stringify(res.body)}`;
      assert.equal(res.status, status, about);
      assert.deepEqual(Object.keys(res.body), ["error"], about);
      assert.ok(!/mallory/i.test(JSON.stringify(res.body)), about);
    }

    // Who may ask, and how.
    const change = JSON.stringify({ action: "pause", id: kept });
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1.evil.example"]) for (const method of ["POST", "GET"]) assert.equal((await raw(method, "/api/recurring", { ...own, host }, method === "POST" ? change : undefined)).status, 403, host);
    for (const origin of ["https://evil.example", "null", "http://127.0.0.1:1", `http://localhost:${port}`]) assert.equal((await post(change, { ...own, origin })).status, 403, origin);
    for (const site of ["cross-site", "same-site"]) assert.equal((await post(change, { host: own.host, "content-type": "application/json", "sec-fetch-site": site })).status, 403, site);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) assert.equal((await post(change, { ...own, "content-type": type })).status, 415, type);
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) assert.equal((await raw(method, "/api/recurring", own, method === "HEAD" ? undefined : change)).status, 405, method);
    for (const at of ["/api/recurring/", "/api/recurring/pause"]) assert.equal((await raw("POST", at, own, change)).status, 404, at);
    assert.equal((await raw("GET", `/api/recurring?action=pause&id=${kept}`, { host: own.host })).status, 200);
    assert.deepEqual(stored(), start);
  } finally {
    await server.close();
  }
});
