// POST /api/recurring: everything that changes the Recurring list, each one thing somebody pressed.
//
// The list is rows of its own (recurring_items), and they are all that is written here: no transaction,
// no account, and nothing said about a merchant elsewhere. What Hearth suggests goes on the list only when
// it is confirmed, and what is confirmed is worked out afresh from the records, so a request can name a
// suggestion but not make one up. Each change comes with a receipt (src/receipt.ts), and undoing it takes that and
// nothing else: what there was before is kept here. Messages are fixed sentences: what was sent is never repeated in one.
import { NOT_PLAIN, categoryName } from "./budgets.ts";
import { asOne } from "./as-one.ts";
import type { Db } from "./db.ts";
import { today as todayStr } from "./money.ts";
import { plainName } from "./names.ts";
import { people } from "./queries.ts";
import { TOO_LATE, isReceipt, newReceipt, sameReceipt } from "./receipt.ts";
import { CADENCES, SECTIONS, SNOOZE_MONTHS, type Cadence, type Charge, type NudgeKind, type RecurringEntry, type Status, type StoredItem, chargesByMerchant, chargesOf, due, merchantOfItem, anotherPrice, monthsOn, nextDue, recurringItems, recurringSuggestions, storedItems } from "./recurring.ts";
import { RequestError } from "./setup.ts";
import { type SpendingKind, isTransferCategory, merchantKey, usualKind } from "./spending.ts";

type Body = Record<string, unknown>;

/** What the form for an item holds. */
const DETAILS = ["name", "section", "amount_cents", "cadence", "next_charge_on", "account_id", "owner", "category"] as const;

/** What can be asked for, and everything each may be sent with. */
const FIELDS = {
  confirm: ["merchant", "section"],
  dismiss: ["merchant"],
  undo: ["id", "receipt"],
  add: DETAILS,
  edit: ["id", ...DETAILS],
  move: ["id", "section"],
  set_owner: ["id", "owner"],
  pause: ["id"],
  resume: ["id"],
  cancel: ["id"],
  uncancel: ["id"],
  remove: ["id"],
  accept_price: ["id", "amount_cents"],
  keep_price: ["id", "amount_cents"],
  nudge_still_using: ["id", "kinds"],
  nudge_snooze: ["id", "kinds"],
} as const;

const MAX_NAME = 60;
const MAX_CENTS = 100_000_000; // $1,000,000, as for a budget
const MAX_ITEMS = 300;
/** A date further off than this, either way, is a slip of the keys. */
const MONTHS_BACK = 12, MONTHS_AHEAD = 24;

const GONE = "That isn't on the list any more.";
const TWICE = "That is on the list already. Change the one that is there, or give each the account that pays it.";

// ── Reading what was sent ────────────────────────────────────────────────────

const oneOf = <T extends string>(value: unknown, choices: readonly T[], otherwise: string): T => {
  if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) throw new RequestError(400, otherwise);
  return value as T;
};
const sectionOf = (value: unknown): SpendingKind => oneOf(value, SECTIONS, "Say whether it is a bill or a subscription.");

/** Its name as it is kept: on one line, and without anything that could be part of an account number. */
function nameOf(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_NAME * 8) throw new RequestError(400, `Give it a name of up to ${MAX_NAME} characters.`);
  const name = plainName(value, "");
  if (name === "" || [...name].length > MAX_NAME || NOT_PLAIN.test(name)) throw new RequestError(400, `Give it a name of up to ${MAX_NAME} characters, in words.`);
  return name;
}

function amountOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_CENTS) throw new RequestError(400, "An amount is a whole number of cents, from $0.01 to $1,000,000.");
  return value;
}

function dateOf(value: unknown, today: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new RequestError(400, "The next charge is a date, given as YYYY-MM-DD.");
  if (value < monthsOn(today, -MONTHS_BACK) || value > monthsOn(today, MONTHS_AHEAD)) throw new RequestError(400, "The next charge must be within the past year or the next two.");
  return value;
}

function accountOf(db: Db, value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || !db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(value)) throw new RequestError(400, "Choose one of the accounts on record, or none.");
  return value;
}

function categoryOf(value: unknown): string | null {
  if (value === null) return null;
  const name = categoryName(value);
  if (name === undefined) throw new RequestError(400, "A category is 1 to 40 characters of plain text.");
  if (isTransferCategory(name)) throw new RequestError(400, "Transfers are your own money moving, not spending, so they can't be on this list.");
  return name;
}

/** Whose it was said to be, as the household spells the name; null for whoever owns the account that pays it. */
function ownerOf(db: Db, value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string") {
    if (value.toLowerCase() === "joint") return "joint";
    const found = people(db).find((p) => p.name.toLowerCase() === value.toLowerCase());
    if (found) return found.name;
  }
  throw new RequestError(400, "Choose someone in the household, joint, or whoever owns the account.");
}

// ── The rows ─────────────────────────────────────────────────────────────────

/** An item that is on the list. One that was turned down is not. */
function itemOf(db: Db, id: unknown): StoredItem {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new RequestError(400, "Say which one it is by its id.");
  const item = storedItems(db).find((i) => i.id === id);
  if (!item) throw new RequestError(404, GONE);
  return item;
}
function listedItem(db: Db, id: unknown): StoredItem {
  const item = itemOf(db, id);
  if (item.status === "dismissed") throw new RequestError(404, GONE);
  return item;
}

type Columns = Partial<Omit<StoredItem, "id" | "created_at" | "updated_at">>;
/** Writes these columns of one row, and that somebody has changed it. The names are from this file, never from a request. */
function update(db: Db, id: number, columns: Columns): void {
  const names = Object.keys(columns);
  db.prepare(`UPDATE recurring_items SET ${[...names.map((name) => `${name} = ?`), "updated_at = datetime('now')"].join(", ")} WHERE id = ?`).run(...Object.values(columns), id);
}
function insert(db: Db, columns: Columns): number {
  if ((db.prepare("SELECT COUNT(*) AS n FROM recurring_items WHERE status <> 'dismissed'").get() as { n: number }).n >= MAX_ITEMS) throw new RequestError(409, `The list holds ${MAX_ITEMS} at most. Remove one to add another.`);
  const names = Object.keys(columns);
  return Number(db.prepare(`INSERT INTO recurring_items (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(columns)).lastInsertRowid);
}
/** Takes one out altogether: its answers and its receipt are deleted by name, and not left for the database to clear up after it. */
function drop(db: Db, id: number): void {
  db.prepare("DELETE FROM recurring_undos WHERE item_id = ?").run(id);
  db.prepare("DELETE FROM recurring_nudges WHERE item_id = ?").run(id);
  db.prepare("DELETE FROM recurring_items WHERE id = ?").run(id);
}

/**
 * Makes room for an item under its merchant and account. Two on the list that would both count the same
 * charges are refused: an item with no account takes them from every account. One that was turned down
 * gives way, since somebody now wants it. Says whether there was one.
 */
function makeRoom(db: Db, item: Pick<StoredItem, "merchant" | "name" | "account_id">, self?: number): boolean {
  const same = storedItems(db).filter((i) => i.id !== self && merchantOfItem(i) === merchantOfItem(item));
  if (same.some((i) => i.status !== "dismissed" && (i.account_id === null || item.account_id === null || i.account_id === item.account_id))) throw new RequestError(409, TWICE);
  const gone = same.filter((i) => i.status === "dismissed" && i.account_id === item.account_id);
  for (const { id } of gone) drop(db, id);
  return same.some((i) => i.status === "dismissed");
}

/** One that was paused or cancelled was not due meanwhile, so it is next due on the first day from now on. */
function startAgain(item: StoredItem, charges: Map<string, Charge[]>, since: string, today: string): Columns {
  const last = chargesOf(item, charges).at(-1)?.posted_on;
  const { next, missed } = nextDue(item, last, today);
  if (!next || !missed || missed < since) return {};
  const from = item.next_charge_on ?? next;
  let n = 0;
  while (due(from, item.cadence, n) < today) n++;
  return { next_charge_on: due(from, item.cadence, n), charged_through: last ?? null };
}

// ── The actions ──────────────────────────────────────────────────────────────

function settleSuggestion(db: Db, body: Body, status: "active" | "dismissed", today: string): number {
  const { merchant } = body;
  if (typeof merchant !== "string" || merchant === "" || merchant.length > 300) throw new RequestError(400, "Say which suggestion it is by its merchant.");
  const section = body.section === undefined ? undefined : sectionOf(body.section);
  const charges = chargesByMerchant(db, today);
  const found = recurringSuggestions(db, today, undefined, charges).find((s) => s.merchant === merchant);
  if (!found) throw new RequestError(409, "Hearth isn't suggesting that any more.");
  return insert(db, {
    name: found.name, merchant, section: section ?? found.section, amount_cents: found.amount_cents, cadence: found.cadence, next_charge_on: found.next_charge_on,
    charged_through: charges.get(merchant)!.at(-1)!.posted_on, account_id: found.account.id, category: found.category, status, origin: "detected",
  });
}

/** Rows of recurring_items and recurring_nudges as they were at one moment. */
interface Rows { items: StoredItem[]; answers: Record<string, string | number | null>[] }
const rowsNow = (db: Db): Rows => ({ items: storedItems(db), answers: db.prepare("SELECT * FROM recurring_nudges ORDER BY item_id, kind").all().map((r) => ({ ...r })) as Rows["answers"] });
/** One item's rows, all of them and every column, as text to compare. `updated_at` alone would not do: it is to the second, and not every change to a row moves it. */
const asItIs = (db: Db, id: number): string => { const { items, answers } = rowsNow(db); return JSON.stringify({ items: items.filter((i) => i.id === id), answers: answers.filter((a) => a.item_id === id) }); };
/** Puts back a row that was kept. Only columns the table has are named: what is in the kept text never gets into the SQL as anything else. */
function putBack(db: Db, table: "recurring_items" | "recurring_nudges", row: object): void {
  const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const kept = Object.entries(row).filter(([name]) => columns.has(name)) as [string, string | number | null][];
  db.prepare(`INSERT INTO ${table} (${kept.map(([name]) => name).join(", ")}) VALUES (${kept.map(() => "?").join(", ")})`).run(...kept.map(([, value]) => value));
}

/**
 * Keeps what a change to an item replaced, in place of what the change before it did, and gives the receipt that
 * takes it back. That is the item as it was, if it was there, and any that were turned down and gave way to it.
 * How the change left the item is kept too, so that a change made anywhere else since is seen.
 * Null when the item is gone altogether: there is nothing to put a receipt beside, and the page asks first.
 */
function keepForUndo(db: Db, id: number, before: Rows): string | null {
  const left = new Set(storedItems(db).map((i) => i.id));
  if (!left.has(id)) return null;
  const items = before.items.filter((i) => i.id === id || !left.has(i.id));
  const was: Rows = { items, answers: before.answers.filter((a) => items.some((i) => i.id === a.item_id)) };
  const receipt = newReceipt();
  db.prepare("INSERT OR REPLACE INTO recurring_undos (item_id, receipt, was, became) VALUES (?, ?, ?, ?)").run(id, receipt, JSON.stringify(was), asItIs(db, id));
  return receipt;
}

/** Takes back the last thing done to an item, as long as nothing else has been done to it since. All of what is put back is from here, and none of it from the request. */
function undo(db: Db, body: Body): number {
  const item = itemOf(db, body.id);
  if (!isReceipt(body.receipt)) throw new RequestError(400, "Send the receipt that came with what is to be undone.");
  const kept = db.prepare("SELECT receipt, was, became FROM recurring_undos WHERE item_id = ?").get(item.id) as { receipt: string; was: string; became: string } | undefined;
  if (!kept || !sameReceipt(kept.receipt, body.receipt)) throw new RequestError(409, TOO_LATE);
  if (kept.became !== asItIs(db, item.id)) throw new RequestError(409, TOO_LATE);
  const { items, answers } = JSON.parse(kept.was) as Rows;
  // One that gave way may have had its id given to another since, and something else may be on the list for the same charges.
  if (items.some((was) => was.id !== item.id && storedItems(db).some((i) => i.id === was.id))) throw new RequestError(409, TOO_LATE);
  for (const was of items) if (was.status !== "dismissed") makeRoom(db, was, item.id);
  // The receipt goes with the item, so it is good once.
  drop(db, item.id);
  for (const was of items) putBack(db, "recurring_items", was);
  for (const was of answers) putBack(db, "recurring_nudges", was);
  return item.id;
}

// ── Answers to what is asked about an item ───────────────────────────────────

const kindsOf = (value: unknown): NudgeKind[] => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2 || !value.every((k) => k === "unused" || k === "duplicate")) throw new RequestError(400, "Say which question it is an answer to.");
  return [...new Set(value as NudgeKind[])];
};
function answer(db: Db, id: number, kind: NudgeKind | "price_change", decision: string, amount_cents: number | null = null, snooze_until: string | null = null): void {
  db.prepare("INSERT OR REPLACE INTO recurring_nudges (item_id, kind, decision, amount_cents, snooze_until) VALUES (?, ?, ?, ?, ?)").run(id, kind, decision, amount_cents, snooze_until);
}
const entryOf = (db: Db, id: number, today: string) => recurringItems(db, today).find((i) => i.id === id);

/** Takes the new price, or says that the old one stands. The price answered about is sent along, so that nobody accepts one they were not shown. */
function settlePrice(db: Db, body: Body, accept: boolean, today: string): number {
  const { id } = listedItem(db, body.id);
  const now_cents = amountOf(body.amount_cents);
  if (entryOf(db, id, today)?.price?.now_cents !== now_cents) throw new RequestError(409, "That isn't the latest price any more.");
  update(db, id, accept ? { amount_cents: now_cents } : {});
  answer(db, id, "price_change", accept ? "accepted" : "kept", now_cents);
  return id;
}

/** "Still using it" is for good, and Snooze for a while. Neither is a change to the item. */
function settleNudge(db: Db, body: Body, snooze: boolean, today: string): number {
  const { id } = listedItem(db, body.id);
  const asked = entryOf(db, id, today)?.nudge?.kinds ?? [];
  const kinds = kindsOf(body.kinds).filter((kind) => asked.includes(kind));
  if (kinds.length === 0) throw new RequestError(409, "Hearth isn't asking about that any more.");
  for (const kind of kinds) answer(db, id, kind, snooze ? "snoozed" : "dismissed", null, snooze ? monthsOn(today, SNOOZE_MONTHS) : null);
  return id;
}

/** The columns for what was sent of an item's details. What was left out is left out. */
function detailsOf(db: Db, body: Body, today: string): Columns {
  const sent = <T>(key: (typeof DETAILS)[number], read: (value: unknown) => T) => (body[key] === undefined ? {} : { [key]: read(body[key]) });
  const owner = body.owner === undefined ? undefined : ownerOf(db, body.owner);
  return {
    ...sent("name", nameOf), ...sent("section", sectionOf), ...sent("amount_cents", amountOf),
    ...sent("cadence", (v) => oneOf<Cadence>(v, CADENCES, "Say whether it is weekly, monthly or yearly.")),
    ...sent("next_charge_on", (v) => dateOf(v, today)), ...sent("account_id", (v) => accountOf(db, v)), ...sent("category", categoryOf),
    ...(owner === undefined ? {} : { owner, owner_set: owner === null ? 0 : 1 }),
  };
}

function add(db: Db, body: Body, today: string): number {
  const sent = detailsOf(db, body, today);
  const { name, amount_cents, cadence } = sent;
  if (name === undefined || amount_cents === undefined || cadence === undefined) throw new RequestError(400, "Give it a name, an amount and how often it is charged.");
  const charges = chargesByMerchant(db, today);
  const item = { ...sent, name, merchant: charges.has(merchantKey(name)) ? merchantKey(name) : null, account_id: sent.account_id ?? null };
  const last = chargesOf(item as StoredItem, charges).at(-1);
  // One that was turned down before is a suggestion that somebody came back to: removing it turns it down again.
  const origin = makeRoom(db, item) ? "detected" : "manual";
  return insert(db, { section: usualKind(sent.category ?? null, amount_cents), ...item, charged_through: sent.next_charge_on && last ? last.posted_on : null, status: "active", origin });
}

function edit(db: Db, body: Body, today: string): number {
  const was = listedItem(db, body.id);
  const sent = detailsOf(db, body, today);
  if (Object.keys(sent).length === 0) throw new RequestError(400, "Say what is to be changed.");
  const charges = chargesByMerchant(db, today);
  // Its charges are found by the name it was added under, so a new name does not lose them.
  const merchant = was.merchant ?? [was.name, sent.name ?? was.name].map(merchantKey).find((key) => charges.has(key)) ?? null;
  const item = { ...was, ...sent, merchant };
  if (merchant !== was.merchant || item.account_id !== was.account_id || item.name !== was.name) makeRoom(db, item, was.id);
  const last = chargesOf(item, charges).at(-1)?.posted_on ?? null;
  // Charged by the year now and not by the month: a year on from the last one, unless a day was given too.
  const counted = sent.cadence && sent.cadence !== was.cadence && sent.next_charge_on === undefined && last ? { next_charge_on: due(last, sent.cadence, 1) } : {};
  const dated = sent.next_charge_on !== undefined || "next_charge_on" in counted ? { charged_through: last } : {};
  update(db, was.id, { ...sent, merchant, ...counted, ...dated });
  // Typed over a price that its last charge agreed with: somebody knows of a new one, and that charge is not held against it.
  const latest = chargesOf(item, charges).at(-1)?.amount_cents;
  if (latest !== undefined && sent.amount_cents !== undefined && !anotherPrice(latest, was.amount_cents) && anotherPrice(latest, sent.amount_cents)) answer(db, was.id, "price_change", "kept", latest);
  return was.id;
}

/** From one status to another, if it is in one it can go from. */
function setStatus(db: Db, id: unknown, from: Status[], status: Status, refusal: string, also: (item: StoredItem) => Columns = () => ({})): number {
  const item = listedItem(db, id);
  if (!from.includes(item.status)) throw new RequestError(409, refusal);
  update(db, item.id, { status, ...also(item) });
  return item.id;
}

/** Off the list. What was added by hand goes altogether; what Hearth found stays as turned down, so that it is not suggested again. */
function remove(db: Db, id: unknown): number {
  const item = listedItem(db, id);
  if (item.origin === "detected") update(db, item.id, { status: "dismissed" });
  else drop(db, item.id);
  return item.id;
}

/**
 * Does the one thing asked for, and answers with the item's id, how it is now (null if it is not on the list), and
 * the receipt that undoes it: null for an undo, and for an item that is gone altogether. The change and its receipt,
 * or the undo and the end of its receipt, are made together or not at all.
 */
export function changeRecurring(db: Db, body: Body, today: string = todayStr()): { id: number; item: RecurringEntry | null; receipt: string | null } {
  const { action, ...rest } = body;
  if (typeof action !== "string" || !Object.hasOwn(FIELDS, action)) throw new RequestError(400, "That isn't something that can be done here.");
  const known = action as keyof typeof FIELDS;
  if (Object.keys(rest).some((key) => !(FIELDS[known] as readonly string[]).includes(key))) throw new RequestError(400, "Send what that action takes, and nothing else.");
  const again = (since: (item: StoredItem) => string | null) => (item: StoredItem) => startAgain(item, chargesByMerchant(db, today), (since(item) ?? today).slice(0, 10), today);
  const act: Record<keyof typeof FIELDS, () => number> = {
    confirm: () => settleSuggestion(db, rest, "active", today),
    dismiss: () => settleSuggestion(db, rest, "dismissed", today),
    undo: () => undo(db, rest),
    add: () => add(db, rest, today),
    edit: () => edit(db, rest, today),
    move: () => { const { id } = listedItem(db, rest.id); update(db, id, { section: sectionOf(rest.section) }); return id; },
    set_owner: () => {
      const { id } = listedItem(db, rest.id);
      if (rest.owner === undefined) throw new RequestError(400, "Choose someone in the household, joint, or whoever owns the account.");
      const owner = ownerOf(db, rest.owner);
      update(db, id, { owner, owner_set: owner === null ? 0 : 1 });
      return id;
    },
    pause: () => setStatus(db, rest.id, ["active"], "paused", "Only one that is active can be paused."),
    resume: () => setStatus(db, rest.id, ["paused"], "active", "That isn't paused.", again((i) => i.updated_at)),
    cancel: () => setStatus(db, rest.id, ["active", "paused"], "cancelled", "That is cancelled already.", () => ({ cancelled_on: today })),
    uncancel: () => setStatus(db, rest.id, ["cancelled"], "active", "That isn't cancelled.", (item) => ({ cancelled_on: null, ...again((i) => i.cancelled_on)(item) })),
    remove: () => remove(db, rest.id),
    accept_price: () => settlePrice(db, rest, true, today),
    keep_price: () => settlePrice(db, rest, false, today),
    nudge_still_using: () => settleNudge(db, rest, false, today),
    nudge_snooze: () => settleNudge(db, rest, true, today),
  };
  return asOne(db, () => {
    const before = known === "undo" ? null : rowsNow(db);
    const id = act[known]();
    return { id, item: entryOf(db, id, today) ?? null, receipt: before && keepForUndo(db, id, before) };
  });
}
