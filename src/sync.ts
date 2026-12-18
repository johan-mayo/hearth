// Bank sync: applies batches of feed data (see batch.ts) to the database. Batches arrive as
// files in an inbox folder on this machine; nothing here listens on the network. The rules:
//
//   - A feed account is linked to one of Hearth's by hand, once. Rows for an account that is
//     not linked are reported and never stored, and accounts are never created from a feed.
//   - An account takes transactions from one place at a time: CSV files before its cutover
//     date, the feed from that day on.
//   - Applying a batch only adds. A row the feed no longer lists, or now describes differently,
//     is noted for review and left exactly as it was. Categories and corrections made in the
//     app are never overwritten.
//   - Applying the same batch twice changes nothing the second time.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { type Batch, type FeedAccount, type FeedTransaction, MAX_BATCH_BYTES, readBatch } from "./batch.ts";
import { type Db, dbPath, inTransaction } from "./db.ts";
import { type Position, applyPositions, knownClass, planPositions } from "./import-positions.ts";
import { ACCOUNT_TYPES, type AccountType, addAccount, addPerson, setBalance } from "./ledger.ts";
import { merchantKey } from "./spending.ts";

// ---------------------------------------------------------------------------------------
// Categories

/**
 * The feed's categories in Hearth's words. The detailed category is tried first, then the
 * broad one. The names on the right are the ones the rest of Hearth already acts on:
 * "Transfer" and "Credit Card Payment" are your own money moving, so they count neither as
 * income nor as spending; "Paycheck" and "Income" read as pay; "Mortgage", "Rent", "Utilities",
 * "Insurance", "Phone", "Internet" and "Loan" read as bills. A null means "known, and left
 * uncategorised". Anything not listed is left uncategorised and reported by `fin sync`, and
 * `fin sync map` adds to or corrects this list without a code change.
 *
 * Only the feed's own published words belong here, the same for every household. Anything particular to
 * this one is kept in its database: feed categories in `feed_category_map`, and what a merchant is filed
 * under in `merchant_categories`. Both are read ahead of this.
 */
export const DEFAULT_CATEGORY_MAP: Record<string, string | null> = {
  INCOME: "Income",
  INCOME_WAGES: "Paycheck",
  INCOME_INTEREST_EARNED: "Interest Income",
  INCOME_DIVIDENDS: "Dividends",
  TRANSFER_IN: "Transfer",
  TRANSFER_OUT: "Transfer",
  // Cash and cheques paid in are not a move between your own accounts, so they are asked about.
  TRANSFER_IN_DEPOSIT: "Deposit",
  LOAN_PAYMENTS: "Loan",
  LOAN_PAYMENTS_CREDIT_CARD_PAYMENT: "Credit Card Payment",
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: "Mortgage",
  BANK_FEES: "Fees & Charges",
  ENTERTAINMENT: "Entertainment",
  FOOD_AND_DRINK: "Food & Dining",
  FOOD_AND_DRINK_GROCERIES: "Groceries",
  FOOD_AND_DRINK_RESTAURANT: "Restaurants",
  FOOD_AND_DRINK_FAST_FOOD: "Fast Food",
  FOOD_AND_DRINK_COFFEE: "Coffee Shops",
  GENERAL_MERCHANDISE: "Shopping",
  GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES: "Clothing",
  GENERAL_MERCHANDISE_SPORTING_GOODS: "Sporting Goods",
  GENERAL_SERVICES: "Services",
  GENERAL_SERVICES_INSURANCE: "Insurance",
  GENERAL_SERVICES_CHILDCARE: "Childcare",
  GENERAL_SERVICES_EDUCATION: "Education",
  GOVERNMENT_AND_NON_PROFIT: "Government",
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: "Taxes",
  GOVERNMENT_AND_NON_PROFIT_DONATIONS: "Charity",
  HOME_IMPROVEMENT: "Home",
  MEDICAL: "Health",
  PERSONAL_CARE: "Personal Care",
  RENT_AND_UTILITIES: "Utilities",
  RENT_AND_UTILITIES_RENT: "Rent",
  RENT_AND_UTILITIES_TELEPHONE: "Mobile Phone",
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: "Internet",
  TRANSPORTATION: "Auto & Transport",
  TRANSPORTATION_GAS: "Gas & Fuel",
  TRAVEL: "Travel",
  OTHER: null,
};

const feedKey = (value: string) => value.trim().toUpperCase().replace(/[\s-]+/g, "_");

/** The built-in map with this database's own additions and corrections laid over it. */
export function categoryMap(db: Db): Map<string, string | null> {
  const map = new Map(Object.entries(DEFAULT_CATEGORY_MAP));
  for (const r of db.prepare("SELECT feed_category, category FROM feed_category_map").all() as { feed_category: string; category: string | null }[]) map.set(r.feed_category, r.category);
  return map;
}

/** Says what a feed category means here from now on. `null` files it as known but uncategorised. */
export function setCategoryMapping(db: Db, feedCategory: string, category: string | null): string {
  const key = feedKey(feedCategory);
  if (!key) throw new Error("Name the feed category to map.");
  db.prepare("INSERT INTO feed_category_map (feed_category, category) VALUES (?, ?) ON CONFLICT (feed_category) DO UPDATE SET category = excluded.category").run(key, category?.trim() || null);
  return key;
}

/**
 * Loads feed category meanings from a JSON object (`{ "FEED_CATEGORY": "Category" or null }`) into this
 * database, all or nothing. It only fills gaps: a meaning already set here was somebody's choice and is
 * kept. What is wrong with a file is said by the entry's place in it, never by quoting it.
 */
export function importCategoryMap(db: Db, text: string): { added: number; kept: number } {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    throw new Error("That file is not valid JSON. Nothing was changed.");
  }
  if (typeof read !== "object" || read === null || Array.isArray(read)) throw new Error("That file should be one JSON object of feed categories and what each means here. Nothing was changed.");
  const entries = new Map<string, string | null>();
  Object.entries(read).forEach(([name, value], i) => {
    const key = feedKey(name);
    const category = typeof value === "string" ? value.trim() : value;
    if (!key || key.length > 100) throw new Error(`Entry ${i + 1} has no usable feed category. Nothing was changed.`);
    if (category !== null && (typeof category !== "string" || !category || category.length > 60)) throw new Error(`Entry ${i + 1} should be a category of up to 60 characters, or null. Nothing was changed.`);
    if (entries.has(key)) throw new Error(`Entry ${i + 1} names a feed category the file already has. Nothing was changed.`);
    entries.set(key, category as string | null);
  });
  if (entries.size === 0) throw new Error("That file has no mappings in it. Nothing was changed.");
  return inTransaction(db, () => {
    const add = db.prepare("INSERT INTO feed_category_map (feed_category, category) VALUES (?, ?) ON CONFLICT (feed_category) DO NOTHING");
    let added = 0;
    for (const [key, category] of entries) added += Number(add.run(key, category).changes);
    return { added, kept: entries.size - added };
  });
}

/** What the map makes of a row's feed categories, and whether it knew either of them. */
function mapped(map: Map<string, string | null>, category: string | null, detail: string | null): { category: string | null; known: boolean; asked: string | null } {
  for (const value of [detail, category]) {
    if (value && map.has(feedKey(value))) return { category: map.get(feedKey(value)) ?? null, known: true, asked: feedKey(value) };
  }
  const asked = detail ?? category;
  return { category: null, known: asked === null, asked: asked ? feedKey(asked) : null };
}

const merchantRules = (db: Db) =>
  new Map((db.prepare("SELECT merchant, category FROM merchant_categories").all() as { merchant: string; category: string }[]).map((r) => [r.merchant, r.category]));

/**
 * Re-files feed rows after the map has been added to. Rows whose merchant has a category
 * chosen in the app are left alone, and so is anything that did not come from a feed.
 */
export function remapCategories(db: Db, dryRun = false) {
  const map = categoryMap(db);
  const rules = merchantRules(db);
  const rows = db.prepare("SELECT id, description, category, feed_category, feed_category_detail FROM transactions WHERE source_txn_id IS NOT NULL").all() as
    { id: number; description: string; category: string | null; feed_category: string | null; feed_category_detail: string | null }[];
  const update = db.prepare("UPDATE transactions SET category = ? WHERE id = ?");
  const changes = new Map<string, { from: string | null; to: string | null; rows: number }>();
  const unmapped = new Map<string, number>();
  for (const r of rows) {
    if (rules.has(merchantKey(r.description))) continue;
    const m = mapped(map, r.feed_category, r.feed_category_detail);
    if (!m.known && m.asked) unmapped.set(m.asked, (unmapped.get(m.asked) ?? 0) + 1);
    if (m.category === r.category) continue;
    const key = `${r.category}→${m.category}`;
    changes.set(key, { from: r.category, to: m.category, rows: (changes.get(key)?.rows ?? 0) + 1 });
    if (!dryRun) update.run(m.category, r.id);
  }
  return { changes: [...changes.values()].sort((a, b) => b.rows - a.rows), unmapped_categories: tally(unmapped, "category") };
}

// ---------------------------------------------------------------------------------------
// Linking

export interface FeedAccountRow {
  source: string; source_account_id: string; institution: string | null; name: string | null; class: FeedAccount["class"]; type: string | null; subtype: string | null;
  account_id: number | null; account: string | null; cutover_on: string | null;
}

/** Every feed account seen so far, with the Hearth account it is linked to if it has one. */
export function feedAccounts(db: Db, also?: Batch): FeedAccountRow[] {
  const rows = db.prepare(
    `SELECT f.source, f.source_account_id, f.institution, f.name, f.class, f.type, f.subtype, l.account_id, a.name AS account, l.cutover_on
     FROM feed_accounts f
     LEFT JOIN account_links l ON l.source = f.source AND l.source_account_id = f.source_account_id
     LEFT JOIN accounts a ON a.id = l.account_id
     ORDER BY f.source, f.institution, f.name`,
  ).all() as unknown as FeedAccountRow[];
  const have = new Set(rows.map((r) => `${r.source}|${r.source_account_id}`));
  for (const a of also?.accounts ?? []) {
    if (have.has(`${also!.source}|${a.sourceAccountId}`)) continue;
    rows.push({ source: also!.source, source_account_id: a.sourceAccountId, institution: a.institution, name: a.name, class: a.class, type: a.type, subtype: a.subtype, account_id: null, account: null, cutover_on: null });
  }
  return rows;
}

/**
 * Lists the batch's accounts as seen, and answers with the ids that are not listed because they have been
 * forgotten. `news` says the batch is a new one: the feed still sends what it mentions, so a forgotten account
 * in it comes back. One that was dealt with before says nothing about now, and leaves it forgotten.
 */
function rememberFeedAccounts(db: Db, batch: Batch, news: boolean): Set<string> {
  const upsert = db.prepare(
    `INSERT INTO feed_accounts (source, source_account_id, institution, name, class, type, subtype) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, source_account_id) DO UPDATE SET
       institution = excluded.institution, name = excluded.name, class = excluded.class, type = excluded.type, subtype = excluded.subtype, seen_at = datetime('now')`,
  );
  const isForgotten = db.prepare("SELECT 1 FROM forgotten_feed_accounts WHERE source = ? AND source_account_id = ?");
  const forgotten = new Set<string>();
  for (const a of batch.accounts) {
    if (news) recallFeedAccount(db, batch.source, a.sourceAccountId);
    else if (isForgotten.get(batch.source, a.sourceAccountId)) { forgotten.add(a.sourceAccountId); continue; }
    upsert.run(batch.source, a.sourceAccountId, a.institution, a.name, a.class, a.type, a.subtype);
  }
  return forgotten;
}

const recallFeedAccount = (db: Db, source: string, id: string) =>
  void db.prepare("DELETE FROM forgotten_feed_accounts WHERE source = ? AND source_account_id = ?").run(source, id);

/** The feed account an id names: the whole id, or enough of the start of it to pick out one. Undefined when there is none. */
function pickFeedAccount(rows: FeedAccountRow[], id: string, source?: string): FeedAccountRow | undefined {
  const all = rows.filter((f) => !source || f.source === source);
  const matches = all.filter((f) => f.source_account_id === id);
  const found = matches.length ? matches : all.filter((f) => f.source_account_id.startsWith(id));
  if (found.length > 1) throw new Error(`"${id}" matches ${found.length} feed accounts. Give more of the id${source ? "" : ", or --source"}.`);
  return found[0];
}

/** Refused: the feed account is linked, so it is in use. */
export class FeedAccountLinkedError extends Error {
  constructor(account: string) { super(`That feed account is linked to "${account}", so it is in use. To forget it, unlink it first: fin unlink "${account}"`); }
}

/**
 * Takes a feed account that is no longer used off the list of those seen, so that it is not asked about any
 * more. Only an unlinked one can go, and only its line in that list does: transactions, balances, holdings,
 * links and batch files are not touched. It stays gone until a new batch mentions it (see `rememberFeedAccounts`).
 */
export function forgetFeedAccount(db: Db, o: { feedAccount: string; source?: string }): FeedAccountRow {
  const feed = pickFeedAccount(feedAccounts(db), o.feedAccount, o.source);
  if (!feed) throw new Error(`No feed account "${o.feedAccount}" has been seen. Run "fin link" to list them.`);
  if (feed.account_id !== null) throw new FeedAccountLinkedError(feed.account!);
  db.prepare("DELETE FROM feed_accounts WHERE source = ? AND source_account_id = ?").run(feed.source, feed.source_account_id);
  db.prepare("INSERT INTO forgotten_feed_accounts (source, source_account_id) VALUES (?, ?) ON CONFLICT (source, source_account_id) DO NOTHING").run(feed.source, feed.source_account_id);
  return feed;
}

/** The day after the last transaction this account got from a file, or null if it never got one. */
export function defaultCutover(db: Db, accountId: number): string | null {
  const row = db.prepare("SELECT date(MAX(posted_on), '+1 day') AS day FROM transactions WHERE account_id = ? AND source_txn_id IS NULL").get(accountId) as { day: string | null };
  return row.day;
}

/**
 * Ties a feed account to a Hearth account. `feedAccount` is the feed's id for it, or enough
 * of the start of it to pick out one. `cutover` left undefined is worked out (see
 * `defaultCutover`); null means take everything the feed has.
 */
export function linkAccount(db: Db, o: { feedAccount: string; account: string; source?: string; cutover?: string | null; batch?: Batch }) {
  const feed = pickFeedAccount(feedAccounts(db, o.batch), o.feedAccount, o.source);
  if (!feed) throw new Error(`No feed account "${o.feedAccount}" has been seen. Run "fin link" to list them, or "fin link --file <batch>" to read them from a batch.`);
  const account = db.prepare("SELECT id, name, class, type FROM accounts WHERE name = ?").get(o.account) as { id: number; name: string; class: string; type: string } | undefined;
  if (!account) throw new Error(`No account named "${o.account}". Run "fin account list" to see the accounts.`);

  const previous = db.prepare("SELECT source, source_account_id, cutover_on FROM account_links WHERE account_id = ?").get(account.id) as { source: string; source_account_id: string; cutover_on: string | null } | undefined;
  // A re-link (the feed gave the account a new id) keeps the date the account went over to the feed.
  const cutover = o.cutover !== undefined ? o.cutover : previous ? previous.cutover_on : defaultCutover(db, account.id);
  db.prepare(
    `INSERT INTO feed_accounts (source, source_account_id, institution, name, class, type, subtype) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, source_account_id) DO NOTHING`,
  ).run(feed.source, feed.source_account_id, feed.institution, feed.name, feed.class, feed.type, feed.subtype);
  recallFeedAccount(db, feed.source, feed.source_account_id); // linked from a batch file after being forgotten: it is in use again
  db.prepare("DELETE FROM account_links WHERE account_id = ? OR (source = ? AND source_account_id = ?)").run(account.id, feed.source, feed.source_account_id);
  db.prepare("INSERT INTO account_links (source, source_account_id, account_id, cutover_on) VALUES (?, ?, ?, ?)").run(feed.source, feed.source_account_id, account.id, cutover);

  const owes = feed.class === "liability";
  const warning = owes !== (account.class === "liability")
    ? `The feed calls this ${owes ? "a debt" : "an asset"}, but "${account.name}" is set up as ${account.class === "liability" ? "a debt" : "an asset"}. Check it is the right account.`
    : null;
  return { source: feed.source, source_account_id: feed.source_account_id, feed_name: feed.name, account: account.name, cutover_on: cutover, replaced: previous && previous.source_account_id !== feed.source_account_id ? previous.source_account_id : null, warning };
}

export function unlinkAccount(db: Db, account: string): boolean {
  return Number(db.prepare("DELETE FROM account_links WHERE account_id = (SELECT id FROM accounts WHERE name = ?)").run(account).changes) > 0;
}

/** The link an account has, if any: where a CSV import must stop so the two sources never overlap. */
export function accountLink(db: Db, accountId: number): { source: string; cutover_on: string | null } | null {
  return (db.prepare("SELECT source, cutover_on FROM account_links WHERE account_id = ?").get(accountId) as { source: string; cutover_on: string | null } | undefined) ?? null;
}

// ---------------------------------------------------------------------------------------
// Starting a new database from a feed

/** A feed's word for an account (its subtype) as one of Hearth's kinds. */
const SUBTYPE_TYPES: Record<string, AccountType> = {
  checking: "checking", "cash management": "checking", prepaid: "checking",
  savings: "savings", "money market": "savings", cd: "savings",
  hsa: "hsa",
  "credit card": "credit_card",
  mortgage: "mortgage",
  loan: "loan", auto: "loan", student: "loan", "home equity": "loan", "line of credit": "loan", consumer: "loan", overdraft: "loan",
  "401k": "401k", "401a": "401k", "403b": "401k", "457b": "401k", pension: "401k", "profit sharing plan": "401k",
  ira: "ira", "sep ira": "ira", "simple ira": "ira", retirement: "ira",
  "roth 401k": "roth_401k", roth: "roth_ira", "roth ira": "roth_ira",
  brokerage: "brokerage", "stock plan": "brokerage", "mutual fund": "brokerage", "non-taxable brokerage account": "brokerage",
  "crypto exchange": "crypto", "non-custodial wallet": "crypto",
};
const TYPE_TYPES: Record<string, AccountType> = { credit: "credit_card", loan: "loan" };
const CLASS_DEFAULT: Record<FeedAccount["class"], AccountType> = { cash: "checking", liability: "other_liability", investment: "brokerage" };

/**
 * The kind of account a feed account becomes here. `guessed` is true when the feed's own words
 * for it were not recognised and the broad class decided; worth a look before relying on it.
 */
export function hearthType(a: Pick<FeedAccount, "class" | "type" | "subtype">): { type: AccountType; guessed: boolean } {
  const owes = a.class === "liability";
  for (const type of [SUBTYPE_TYPES[(a.subtype ?? "").toLowerCase()], TYPE_TYPES[(a.type ?? "").toLowerCase()]]) {
    // A word that contradicts the feed's own class (a "savings" debt) is not believed.
    if (type && (ACCOUNT_TYPES[type].class === "liability") === owes) return { type, guessed: false };
  }
  return { type: CLASS_DEFAULT[a.class], guessed: true };
}

export interface CreatedAccount { source_account_id: string; name: string; type: AccountType; guessed: boolean; institution: string | null; feed_kind: string; symbols: string[] }

/**
 * For a database with no accounts yet: makes one account per feed account in the batch, in
 * `owner`'s name, and links each to its feed account with no cutover, since there is no
 * earlier history for the feed to overlap. Everywhere else accounts are linked by hand; this
 * is the one place a feed is allowed to create them, and only into an empty database.
 */
function bootstrapAccounts(db: Db, batch: Batch, owner?: string): CreatedAccount[] {
  if (hasAccounts(db)) throw new Error("This database already has accounts, so none are created from the feed. Link feed accounts with \"fin link\".");
  const household = db.prepare("SELECT name FROM people ORDER BY id").all() as { name: string }[];
  // With one person in the household the accounts are theirs; otherwise it has to be said.
  const name = owner?.trim() || (household.length === 1 ? household[0]!.name : "");
  if (!name || name.toLowerCase() === "joint") throw new Error("Say whose accounts these are with --owner <name>.");
  const person = household.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!person && household.length > 0) throw new Error(`"${name}" isn't in the household. Choose ${household.map((p) => p.name).join(", ")}.`);
  if (!person) addPerson(db, { name, birthYear: null, relationship: "self" });

  rememberFeedAccounts(db, batch, true);
  const taken = new Set<string>();
  const link = db.prepare("INSERT INTO account_links (source, source_account_id, account_id, cutover_on) VALUES (?, ?, ?, NULL)");
  return batch.accounts.map((a) => {
    const { type, guessed } = hearthType(a);
    const kind = (a.subtype ?? a.type ?? a.class).replace(/\b\w/g, (c) => c.toUpperCase());
    // The feed's own name for it; failing that, or when two accounts share one, the bank's name goes in front.
    const candidates = [a.name, [a.institution, a.name ?? kind].filter(Boolean).join(" "), [a.institution, a.name, kind].filter(Boolean).join(" ")].filter((c): c is string => Boolean(c));
    let chosen = candidates.find((c) => !taken.has(c.toLowerCase())) ?? candidates.at(-1) ?? kind;
    for (let n = 2; taken.has(chosen.toLowerCase()); n++) chosen = `${candidates.at(-1) ?? kind} ${n}`;
    taken.add(chosen.toLowerCase());
    const id = addAccount(db, { name: chosen, type, institution: a.institution ?? undefined, owner: person?.name ?? name });
    link.run(batch.source, a.sourceAccountId, id);
    return { source_account_id: a.sourceAccountId, name: chosen, type, guessed, institution: a.institution, feed_kind: [a.class, a.type, a.subtype].filter(Boolean).join(" / "), symbols: [] };
  });
}

// ---------------------------------------------------------------------------------------
// Applying a batch

/** Account types whose transactions are money spent and received, as opposed to trades. */
const CASH_TYPES = new Set(["checking", "savings", "credit_card", "loan", "mortgage", "other_liability"]);

/** What a feed's word for a security says about its kind, when Hearth has not been told. */
const SECURITY_TYPE_CLASS: Record<string, string> = {
  cash: "cash", "money market": "cash", "mutual fund": "fund", etf: "fund", fund: "fund", equity: "stock", stock: "stock",
  "fixed income": "bond", bond: "bond", cryptocurrency: "crypto", crypto: "crypto",
};

interface Tally { name: string | null; institution: string | null; class: string; transactions: number; balances: number; holdings: number }

export interface SyncCounts {
  /** True when a newer batch from this source has already been applied: this one only fills gaps. */
  stale: boolean;
  transactions: {
    inserted: number; duplicate: number; before_cutover: number; already_in_csv: number; unlinked: number; not_a_cash_account: number;
    rekeyed: number; changed: number; not_seen: number;
  };
  balances: { written: number; unchanged: number; kept_manual: number; kept_newer: number; unlinked: number };
  holdings: { written: number; closed: number; skipped: number; unlinked: number; empty_snapshots: number };
  /** `forgotten`: it was said to be no longer used, so it is not one to ask about. What the batch held for it is still not stored. */
  unknown_accounts: ({ source_account_id: string; forgotten?: true } & Tally)[];
  unmapped_categories: { category: string; rows: number }[];
  unclassified_symbols: string[];
}

const tally = <K extends string>(map: Map<string, number>, key: K) =>
  [...map].map(([value, rows]) => ({ [key]: value, rows }) as Record<K, string> & { rows: number }).sort((a, b) => b.rows - a.rows || a[key].localeCompare(b[key]));

const feedDedupeKey = (source: string, id: string) => createHash("sha256").update(`feed|${source}|${id}`).digest("hex");

/** A holding's name here: its ticker, or failing that a name that is kept the same from one batch to the next. */
function symbolFor(db: Db, source: string, h: { sourceSecurityId: string; symbol: string | null; name: string; type: string | null }): string {
  const cash = /^(cash|money market)$/i.test(h.type ?? "");
  // Cash is cash whatever the feed calls it ("CUR:USD"), so it lines up with cash from a positions file.
  if (h.symbol) return cash && /^CUR:/i.test(h.symbol) ? "CASH" : h.symbol;
  const kept = db.prepare("SELECT symbol FROM feed_securities WHERE source = ? AND source_security_id = ?").get(source, h.sourceSecurityId) as { symbol: string } | undefined;
  if (kept) return kept.symbol;
  const symbol = cash ? "CASH" : h.name.toUpperCase().slice(0, 40).trim();
  db.prepare("INSERT INTO feed_securities (source, source_security_id, symbol) VALUES (?, ?, ?)").run(source, h.sourceSecurityId, symbol);
  return symbol;
}

/**
 * Applies one batch. The caller holds the transaction, so a dry run is this followed by a
 * rollback: what it reports is exactly what a real run would do. `again` says the batch was put
 * away as dealt with and is being gone back over, whether or not this database has a record of it.
 */
export function applyBatch(db: Db, batch: Batch, file: string | null = null, again = false): SyncCounts {
  const stale = db.prepare("SELECT 1 FROM sync_runs WHERE status = 'applied' AND source = ? AND created_at > ? LIMIT 1").get(batch.source, batch.createdAt) !== undefined;
  const news = !again && db.prepare("SELECT 1 FROM sync_runs WHERE status = 'applied' AND source = ? AND batch_id = ? LIMIT 1").get(batch.source, batch.batchId) === undefined;
  const runId = Number(db.prepare("INSERT INTO sync_runs (batch_id, source, created_at, file, status) VALUES (?, ?, ?, ?, 'applied')").run(batch.batchId, batch.source, batch.createdAt, file).lastInsertRowid);
  const forgotten = rememberFeedAccounts(db, batch, news);

  const links = new Map(
    (db.prepare(
      `SELECT l.source_account_id, l.cutover_on, l.linked_at, a.id, a.name, a.type FROM account_links l JOIN accounts a ON a.id = l.account_id WHERE l.source = ?`,
    ).all(batch.source) as { source_account_id: string; cutover_on: string | null; linked_at: string; id: number; name: string; type: string }[]).map((l) => [l.source_account_id, l]),
  );
  const unknown = new Map<string, Tally>();
  const missed = (id: string, what: "transactions" | "balances" | "holdings") => {
    const a = batch.accounts.find((x) => x.sourceAccountId === id)!;
    const t = unknown.get(id) ?? { name: a.name, institution: a.institution, class: a.class, transactions: 0, balances: 0, holdings: 0 };
    t[what]++;
    unknown.set(id, t);
  };
  // An account the feed lists but sends nothing for is still worth mentioning: it can be linked.
  for (const a of batch.accounts) if (!links.has(a.sourceAccountId)) unknown.set(a.sourceAccountId, { name: a.name, institution: a.institution, class: a.class, transactions: 0, balances: 0, holdings: 0 });

  const counts: SyncCounts = {
    stale,
    transactions: { inserted: 0, duplicate: 0, before_cutover: 0, already_in_csv: 0, unlinked: 0, not_a_cash_account: 0, rekeyed: 0, changed: 0, not_seen: 0 },
    balances: { written: 0, unchanged: 0, kept_manual: 0, kept_newer: 0, unlinked: 0 },
    holdings: { written: 0, closed: 0, skipped: 0, unlinked: 0, empty_snapshots: 0 },
    unknown_accounts: [], unmapped_categories: [], unclassified_symbols: [],
  };

  // ---- Transactions
  const complete = batch.coverage.filter((c) => c.kind === "transactions" && c.complete);
  const covered = (sourceAccountId: string, day: string) => complete.some((c) => c.sourceAccountId === sourceAccountId && c.from <= day && day <= c.to);
  const bySourceId = db.prepare("SELECT id, posted_on, amount_cents, description FROM transactions WHERE source = ? AND source_txn_id = ?");
  const sameContent = db.prepare(
    "SELECT id, source_txn_id, imported_at FROM transactions WHERE source = ? AND account_id = ? AND posted_on = ? AND amount_cents = ? AND description = ? AND source_txn_id IS NOT NULL ORDER BY id",
  );
  const inSlot = db.prepare(
    `SELECT COALESCE(SUM(source_txn_id IS NULL), 0) AS from_file, COALESCE(SUM(source_txn_id IS NOT NULL), 0) AS from_feed
     FROM transactions WHERE account_id = ? AND posted_on = ? AND amount_cents = ?`,
  );
  const insert = db.prepare(
    `INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, source, dedupe_key, source_txn_id, merchant_name, feed_category, feed_category_detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rekey = db.prepare("UPDATE transactions SET source_txn_id = ?, dedupe_key = ? WHERE id = ?");
  const note = db.prepare(
    `INSERT INTO sync_reviews (kind, transaction_id, run_id, detail) VALUES (?, ?, ?, ?)
     ON CONFLICT (kind, transaction_id) DO UPDATE SET
       state = CASE WHEN sync_reviews.state = 'dismissed' AND sync_reviews.detail IS excluded.detail THEN 'dismissed' ELSE 'open' END,
       run_id = CASE WHEN sync_reviews.state = 'open' AND sync_reviews.detail IS excluded.detail THEN sync_reviews.run_id ELSE excluded.run_id END,
       detail = excluded.detail`,
  );
  const settle = db.prepare("UPDATE sync_reviews SET state = 'resolved' WHERE transaction_id = ? AND kind = ? AND state = 'open'");
  const isOpen = db.prepare("SELECT 1 FROM sync_reviews WHERE kind = ? AND transaction_id = ? AND state = 'open'");
  /** Notes a disagreement, and says whether it is waiting on someone: one already dismissed stays dismissed. */
  const raise = (kind: "changed" | "not_seen", transactionId: number, detail: string | null) => {
    note.run(kind, transactionId, runId, detail);
    return isOpen.get(kind, transactionId) !== undefined;
  };

  const map = categoryMap(db);
  const rules = merchantRules(db);
  const unmapped = new Map<string, number>();
  const batchIds = new Set(batch.transactions.map((t) => t.sourceTxnId));
  /** Rows in the database this batch accounted for, one way or another. */
  const seen = new Set<number>();
  const fresh = new Map<string, { accountId: number; rows: FeedTransaction[] }>();
  /** Per account, day and amount: how many rows the batch has in all, and how many of them are new to the database. */
  const slots = new Map<string, { inBatch: number; freshLeft: number }>();
  const slotOf = (accountId: number, t: FeedTransaction) => `${accountId}|${t.date}|${t.amountCents}`;

  for (const t of batch.transactions) {
    const link = links.get(t.sourceAccountId);
    if (!link) { counts.transactions.unlinked++; missed(t.sourceAccountId, "transactions"); continue; }
    if (!CASH_TYPES.has(link.type)) { counts.transactions.not_a_cash_account++; continue; }
    if (link.cutover_on && t.date < link.cutover_on) { counts.transactions.before_cutover++; continue; }
    const have = bySourceId.get(batch.source, t.sourceTxnId) as { id: number; posted_on: string; amount_cents: number; description: string } | undefined;
    const slot = slots.get(slotOf(link.id, t)) ?? { inBatch: 0, freshLeft: 0 };
    slot.inBatch++;
    if (!have) slot.freshLeft++;
    slots.set(slotOf(link.id, t), slot);
    if (have) {
      seen.add(have.id);
      if (have.posted_on === t.date && have.amount_cents === t.amountCents && have.description === t.description) {
        counts.transactions.duplicate++;
        if (!stale) { settle.run(have.id, "changed"); settle.run(have.id, "not_seen"); }
      } else if (!stale) {
        // The feed now tells this row differently. What Hearth has stays; the difference is put to a person.
        if (raise("changed", have.id, JSON.stringify({ posted_on: t.date, amount_cents: t.amountCents, description: t.description }))) counts.transactions.changed++;
        settle.run(have.id, "not_seen");
      }
      continue;
    }
    const key = `${link.id}|${t.date}|${t.amountCents}|${t.description}`;
    const group = fresh.get(key) ?? { accountId: link.id, rows: [] };
    group.rows.push(t);
    fresh.set(key, group);
  }

  // Rows the batch has that the database does not know by id. Before adding one, two other ways
  // it could already be here are ruled out, so that a re-linked feed or an overlapping file never doubles it.
  for (const { accountId, rows } of fresh.values()) {
    rows.sort((a, b) => a.sourceTxnId.localeCompare(b.sourceTxnId));
    const first = rows[0]!;
    // 1. The feed gave the same row a new id (it does when a connection is re-made): the row here
    //    has the same account, day, amount and description, and its old id is not in the batch.
    //    That absence means something in two cases: the batch claims to list everything for that
    //    day, or the row came in before the account was last linked, under ids since replaced.
    const whole = covered(first.sourceAccountId, first.date);
    const linkedAt = links.get(first.sourceAccountId)!.linked_at;
    const orphans = stale ? []
      : (sameContent.all(batch.source, accountId, first.date, first.amountCents, first.description) as { id: number; source_txn_id: string; imported_at: string }[])
        .filter((r) => !batchIds.has(r.source_txn_id) && (whole || r.imported_at < linkedAt));
    for (const t of rows) {
      const slot = slots.get(slotOf(accountId, t))!;
      const freshLeft = slot.freshLeft--;
      const orphan = orphans.shift();
      if (orphan) {
        rekey.run(t.sourceTxnId, feedDedupeKey(batch.source, t.sourceTxnId), orphan.id);
        seen.add(orphan.id);
        counts.transactions.rekeyed++;
        continue;
      }
      // 2. A row from a CSV file for the same account, day and amount. With the cutover where it
      //    belongs there are none; this is for a cutover set by hand inside what a file covered.
      //    Of the batch's rows for that day and amount, as many are left out as the file already
      //    supplied, and which ones is settled by how many are still owed, so a second run agrees.
      const here = inSlot.get(accountId, t.date, t.amountCents) as { from_file: number; from_feed: number };
      if (Number(here.from_file) > 0 && freshLeft > slot.inBatch - Number(here.from_file) - Number(here.from_feed)) {
        counts.transactions.already_in_csv++;
        continue;
      }
      const m = mapped(map, t.category, t.categoryDetail);
      if (!m.known && m.asked) unmapped.set(m.asked, (unmapped.get(m.asked) ?? 0) + 1);
      // A category chosen for this merchant in the app wins over whatever the feed says, as it does for a CSV file.
      const category = rules.get(merchantKey(t.description)) ?? m.category;
      const id = Number(insert.run(accountId, t.date, t.amountCents, t.description, category, batch.source, feedDedupeKey(batch.source, t.sourceTxnId), t.sourceTxnId, t.merchantName, t.category, t.categoryDetail).lastInsertRowid);
      seen.add(id);
      counts.transactions.inserted++;
    }
  }

  // Rows this source gave before that a complete window no longer contains.
  if (!stale) {
    const within = db.prepare("SELECT id FROM transactions WHERE source = ? AND account_id = ? AND source_txn_id IS NOT NULL AND posted_on BETWEEN ? AND ?");
    const looked = new Set<number>();
    for (const c of complete) {
      const link = links.get(c.sourceAccountId);
      if (!link) continue;
      const from = link.cutover_on && link.cutover_on > c.from ? link.cutover_on : c.from;
      for (const row of within.all(batch.source, link.id, from, c.to) as { id: number }[]) {
        if (seen.has(row.id) || looked.has(row.id)) continue;
        looked.add(row.id);
        if (raise("not_seen", row.id, null)) counts.transactions.not_seen++;
      }
    }
  }

  // ---- Balances: the feed's own date, and the amount owed for a debt, both as Hearth keeps them.
  const snapshot = db.prepare("SELECT balance_cents, source FROM balance_snapshots WHERE account_id = ? AND as_of = ?");
  for (const b of batch.balances) {
    const link = links.get(b.sourceAccountId);
    if (!link) { counts.balances.unlinked++; missed(b.sourceAccountId, "balances"); continue; }
    const have = snapshot.get(link.id, b.asOf) as { balance_cents: number; source: string } | undefined;
    if (have?.balance_cents === b.currentCents) counts.balances.unchanged++;
    // A balance typed in by hand is a person's word for that day, and the feed does not overrule it.
    else if (have?.source === "manual") counts.balances.kept_manual++;
    else if (have && stale) counts.balances.kept_newer++;
    else {
      setBalance(db, { account: link.name, balanceCents: b.currentCents, asOf: b.asOf, source: batch.source });
      counts.balances.written++;
    }
  }

  // ---- Holdings: one snapshot per account per day, through the same code a positions file goes through.
  const snapshots = new Map<string, { sourceAccountId: string; asOf: string; positions: Map<string, Position>; hints: Record<string, string> }>();
  for (const h of batch.holdings) {
    const link = links.get(h.sourceAccountId);
    if (!link) { counts.holdings.unlinked++; missed(h.sourceAccountId, "holdings"); continue; }
    const key = `${h.sourceAccountId}|${h.asOf}`;
    const snap = snapshots.get(key) ?? { sourceAccountId: h.sourceAccountId, asOf: h.asOf, positions: new Map<string, Position>(), hints: {} as Record<string, string> };
    const symbol = symbolFor(db, batch.source, h);
    const held = snap.positions.get(symbol);
    if (held) {
      held.value_cents += h.valueCents;
      held.quantity = (held.quantity ?? 0) + h.quantity;
      held.cost_basis_cents = held.cost_basis_cents === null && h.costBasisCents === null ? null : (held.cost_basis_cents ?? 0) + (h.costBasisCents ?? 0);
    } else {
      snap.positions.set(symbol, { symbol, description: h.name, quantity: h.quantity, value_cents: h.valueCents, cost_basis_cents: h.costBasisCents });
    }
    // What Hearth was told about a symbol (employer stock, say) stands; the feed's word for it is only a fallback.
    const kind = knownClass(db, symbol, h.name) ?? SECURITY_TYPE_CLASS[(h.type ?? "").toLowerCase()];
    if (kind) snap.hints[symbol] = kind;
    snapshots.set(key, snap);
  }
  const unclassified = new Set<string>();
  const anyHeld = db.prepare("SELECT 1 FROM holdings WHERE account_id = ? AND as_of = ? LIMIT 1");
  const latestHeld = db.prepare("SELECT MAX(as_of) AS day FROM holdings WHERE account_id = ?");
  for (const snap of [...snapshots.values()].sort((a, b) => a.asOf.localeCompare(b.asOf))) {
    const link = links.get(snap.sourceAccountId)!;
    if (stale && anyHeld.get(link.id, snap.asOf)) { counts.holdings.skipped += snap.positions.size; continue; }
    const plan = planPositions(db, link.id, [...snap.positions.values()], snap.hints);
    const whole = batch.coverage.some((c) => c.kind === "holdings" && c.complete && c.sourceAccountId === snap.sourceAccountId && c.from <= snap.asOf && snap.asOf <= c.to);
    const latest = (latestHeld.get(link.id) as { day: string | null }).day;
    // Only a snapshot that claims to be everything, and is the newest on record, says a position has gone.
    if (!whole || stale || (latest !== null && snap.asOf < latest)) plan.sold = [];
    applyPositions(db, link.name, plan, snap.asOf, false);
    counts.holdings.written += plan.positions.length;
    counts.holdings.closed += plan.sold.length;
    for (const p of plan.positions) if (!p.asset_class) unclassified.add(p.symbol);
  }
  // A "complete" snapshot with nothing in it is more likely a feed that failed than an account emptied, so it closes nothing.
  for (const c of batch.coverage) {
    if (c.kind === "holdings" && c.complete && links.has(c.sourceAccountId) && !batch.holdings.some((h) => h.sourceAccountId === c.sourceAccountId)) counts.holdings.empty_snapshots++;
  }

  counts.unknown_accounts = [...unknown].map(([source_account_id, t]) => ({ source_account_id, ...t, ...(forgotten.has(source_account_id) && { forgotten: true as const }) }));
  counts.unmapped_categories = tally(unmapped, "category");
  counts.unclassified_symbols = [...unclassified].sort();
  db.prepare("UPDATE sync_runs SET counts = ? WHERE id = ?").run(JSON.stringify(counts), runId);
  return counts;
}

// ---------------------------------------------------------------------------------------
// Files and the inbox

/**
 * Where batches are dropped: FIN_INBOX, or failing that `inbox/` beside the database, so a test
 * or demo database has its own. The app's server says which database it was started on, since
 * that need not be the one the environment names.
 */
export function inboxDir(database: string = dbPath()): string {
  return process.env.FIN_INBOX || join(dirname(database), "inbox");
}

/**
 * Puts one batch, given as its text, in the inbox for `fin sync` or the app to apply: `fin inbox add`, for
 * whoever can't write to the inbox, since it is Hearth's user's alone. Checked first, as a sync would check it:
 * one that wouldn't be applied is refused and nothing is written. It arrives whole or not at all, under a name
 * of its own, 0600, and never in place of a file already there.
 */
/** A batch being added that isn't all there yet: never applied, since it isn't `.json`. */
const ADDING = /^\.adding-[0-9a-f]{12}\.partial$/;

export function addToInbox(text: string, dir: string = inboxDir(), now = new Date()): { name: string; batch: Batch } {
  if (Buffer.byteLength(text) > MAX_BATCH_BYTES) throw new Error(`The batch is larger than ${MAX_BATCH_BYTES / 1024 / 1024} MB. Send it as several batches. Nothing was added.`);
  const read = readBatch(text);
  if (!read.ok) throw new Error(`That isn't a usable batch. Nothing was added.\n  ${read.errors.join("\n  ")}`);
  if (!existsSync(dirname(dir))) throw new Error("There is no database there yet. Nothing was added.");
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new Error(`${dir} isn't a folder of its own (it is a link or a file). Nothing was added.`);
  if (process.getuid && info.uid !== process.getuid()) throw new Error(`${dir} belongs to another user. Nothing was added.`);
  if ((info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700); // as the backups folder: this user's alone
  // Left by one that was stopped half way: not touched until it is an hour old, in case it is still going.
  for (const left of readdirSync(dir)) {
    if (!ADDING.test(left)) continue;
    const at = lstatSync(join(dir, left), { throwIfNoEntry: false });
    if (at?.isFile() && Date.now() - at.mtimeMs > 3_600_000) rmSync(join(dir, left), { force: true });
  }
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const name = `added-${stamp}-${randomBytes(4).toString("hex")}.json`;
  const partial = join(dir, `.adding-${randomBytes(6).toString("hex")}.partial`);
  try {
    const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600); // whatever the umask
      const bytes = Buffer.from(text, "utf8");
      // A write may take only part of what it is given: go on until all of it is down.
      for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(partial, join(dir, name)); // fails rather than replace one already there
  } finally {
    rmSync(partial, { force: true });
  }
  return { name, batch: read.batch };
}

export interface SyncResult {
  file: string;
  ok: boolean;
  dry_run: boolean;
  batch?: { batch_id: string; source: string; created_at: string };
  counts?: SyncCounts;
  errors?: string[];
  /** Set when the inbox skipped a file because its batch had already been applied in full. */
  already_applied?: boolean;
  /** Accounts made from the feed, when a new database was started from this batch. */
  created?: CreatedAccount[];
}

/** Asks for a database with no accounts to be started from the feed's own: see `bootstrapAccounts`. */
export interface Bootstrap { owner?: string }

/** Whether accounts may still be made from a feed: only while there are none. */
export const hasAccounts = (db: Db) => Number((db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n) > 0;

function fail(db: Db, file: string, errors: string[], dryRun: boolean, batch?: Batch): SyncResult {
  if (!dryRun) {
    db.prepare("INSERT INTO sync_runs (batch_id, source, created_at, file, status, errors) VALUES (?, ?, ?, ?, 'failed', ?)")
      .run(batch?.batchId ?? null, batch?.source ?? null, batch?.createdAt ?? null, basename(file), JSON.stringify(errors));
  }
  return { file, ok: false, dry_run: dryRun, errors };
}

/**
 * Applies one batch file, all of it or none. `undo` does the work and then takes it back, which
 * is what a dry run of a single file is. `dryRun` only says what to call it and whether a refusal
 * is logged: the inbox's dry run keeps each file's work until the end, so that the next file is
 * judged against it, and then takes all of it back at once.
 */
function applyFile(db: Db, file: string, o: { dryRun: boolean; undo: boolean; bootstrap?: Bootstrap; skipApplied?: boolean; again?: boolean }): SyncResult {
  const dryRun = o.dryRun;
  let text: string;
  try {
    if (statSync(file).size > MAX_BATCH_BYTES) return fail(db, file, [`The file is larger than ${MAX_BATCH_BYTES / 1024 / 1024} MB. Send it as several batches.`], dryRun);
    text = readFileSync(file, "utf8");
  } catch (err) {
    return fail(db, file, [`Could not read the file: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`], dryRun);
  }
  const read = readBatch(text);
  if (!read.ok) return fail(db, file, read.errors, dryRun);
  const { batch } = read;
  // Only a file that has passed every check can be recognised as one applied before: its id alone proves nothing.
  if (o.skipApplied && appliedInFull(db, batch.batchId)) return { file, ok: true, dry_run: false, already_applied: true, batch: { batch_id: batch.batchId, source: batch.source, created_at: batch.createdAt } };
  db.exec("SAVEPOINT batch");
  try {
    // Only the first batch into an empty database makes accounts; the ones after it find them linked.
    const created = o.bootstrap && !hasAccounts(db) ? bootstrapAccounts(db, batch, o.bootstrap.owner) : undefined;
    const counts = applyBatch(db, batch, basename(file), o.again);
    const held = db.prepare("SELECT DISTINCT h.symbol FROM holdings h JOIN accounts a ON a.id = h.account_id WHERE a.name = ? ORDER BY h.symbol");
    for (const c of created ?? []) c.symbols = (held.all(c.name) as { symbol: string }[]).map((r) => r.symbol);
    if (o.undo) db.exec("ROLLBACK TO batch");
    db.exec("RELEASE batch");
    return { file, ok: true, dry_run: dryRun, batch: { batch_id: batch.batchId, source: batch.source, created_at: batch.createdAt }, counts, ...(created && { created }) };
  } catch (err) {
    db.exec("ROLLBACK TO batch");
    db.exec("RELEASE batch");
    return fail(db, file, [`Applying the batch failed, and nothing was changed: ${(err as Error).message}`], dryRun, batch);
  }
}

/** Applies one batch file, all of it or none. With `dryRun` the work is done and then undone. */
export function syncFile(db: Db, file: string, dryRun = false, bootstrap?: Bootstrap): SyncResult {
  return applyFile(db, file, { dryRun, undo: dryRun, bootstrap });
}

const batchFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => join(dir, f)) : []);

function putAway(file: string, dir: string, errors?: string[]): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const to = join(dir, basename(file));
  renameSync(file, to);
  chmodSync(to, 0o600);
  if (errors) writeFileSync(`${to}.error.txt`, `${errors.join("\n")}\n`, { mode: 0o600 });
}

/** Another sync is at work on the inbox: the command line's, or the app's. */
export class SyncBusyError extends Error {
  constructor() { super("A bank sync is already running. Try again in a moment."); }
}

const LOCK = ".sync.lock.db";

/**
 * Runs `work` as the only sync on this inbox, or throws SyncBusyError when another is at work:
 * the app's, `fin sync`, or a second request.
 *
 * The lock is not a note that a process leaves and later clears away. It is a lock the
 * operating system holds on a file in the inbox, taken the way the database takes its own (an
 * empty SQLite file, held exclusively for as long as the work runs). Two things follow. It ends
 * when its holder does, however that happens, so there is never one left over to be judged
 * stale and taken from a run that is only slow. And letting go removes nothing, so a run that
 * finishes cannot take away a lock that has since passed to someone else.
 *
 * It is asked for once and never waited for: a second sync is told at once that one is running.
 * Since nothing takes the lock from a run that hangs, such a run has to be seen instead, and
 * `syncRunning` is how. The file itself stays in the inbox, empty and readable only by its
 * owner. It says nothing about who holds it; the time it was last changed is when the run
 * holding it began.
 */
export function withSyncLock<T>(work: () => T, dir: string = inboxDir()): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, LOCK);
  // Made for its owner alone, and put back to that if it was found any other way.
  const fd = openSync(path, "a", 0o600);
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    try {
      lock.exec("PRAGMA busy_timeout = 0");
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      // Someone else holds it. Anything else is a real fault and is not hidden.
      if (sqliteBusy(err)) throw new SyncBusyError();
      throw err;
    }
    const began = new Date();
    utimesSync(path, began, began);
    return work();
  } finally {
    lock.close();
  }
}

/** SQLite's "busy" (5), whatever detail comes with it: the file is locked by another connection. */
const sqliteBusy = (err: unknown): boolean => (Number((err as { errcode?: number }).errcode) & 0xff) === 5;

/**
 * Whether a sync is at work on this inbox now and, if so, since when. Only a look: it opens the
 * lock's file read-only, asks once without waiting, and writes and creates nothing, so it can
 * be asked as often as the app likes. A run that has hung shows up here for as long as it hangs.
 *
 * For the instant the look takes, a sync starting at that same instant can be told one is
 * running; asking again gets through. `since` is read just after the lock is found held, so in
 * the moment a run begins it can still be the time of the run before.
 */
export function syncRunning(dir: string = inboxDir()): { since: string } | null {
  const path = join(dir, LOCK);
  if (!existsSync(path)) return null;
  let look: DatabaseSync | undefined;
  try {
    look = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    look.exec("PRAGMA busy_timeout = 0");
    look.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    return null;
  } catch (err) {
    // A file that cannot be read as a lock is not a sync running. Taking the lock is what reports that fault.
    if (!sqliteBusy(err)) return null;
    try { return { since: new Date(statSync(path).mtimeMs).toISOString() }; } catch { return null; }
  } finally {
    look?.close();
  }
}

/** What reading a batch file came to, remembered while the file stays as it is, so that looking again costs nothing. */
const looked = new Map<string, { size: number; mtimeMs: number; found: PendingFile }>();
type PendingFile =
  | { ok: true; batch_id: string; source: string; created_at: string; accounts: string[]; transactions: number; balances: number; holdings: number }
  | { ok: false; errors: string[] };

/**
 * What is waiting in the inbox, without applying or moving any of it: the batches that are
 * well-formed and not yet applied, in counts only, and the files that would be refused, each
 * with its first reasons. Reads only the inbox folder; nothing is written anywhere.
 */
export function inboxPending(db: Db, dir: string = inboxDir()) {
  const files = batchFiles(dir);
  for (const known of looked.keys()) if (!files.includes(known)) looked.delete(known);
  const ready: { file: string; batch_id: string; source: string; created_at: string; accounts: number; transactions: number; balances: number; holdings: number }[] = [];
  const rejected: { file: string; errors: string[] }[] = [];
  const accounts = new Set<string>();
  let alreadyDone = 0;
  for (const file of files) {
    let found: PendingFile;
    try {
      const { size, mtimeMs } = statSync(file);
      const before = looked.get(file);
      if (before && before.size === size && before.mtimeMs === mtimeMs) found = before.found;
      else {
        if (size > MAX_BATCH_BYTES) found = { ok: false, errors: [`The file is larger than ${MAX_BATCH_BYTES / 1024 / 1024} MB.`] };
        else {
          const read = readBatch(readFileSync(file, "utf8"));
          found = read.ok
            ? { ok: true, batch_id: read.batch.batchId, source: read.batch.source, created_at: read.batch.createdAt, accounts: read.batch.accounts.map((a) => `${read.batch.source}|${a.sourceAccountId}`), transactions: read.batch.transactions.length, balances: read.batch.balances.length, holdings: read.batch.holdings.length }
            : { ok: false, errors: read.errors.slice(0, 3) };
        }
        looked.set(file, { size, mtimeMs, found });
      }
    } catch (err) {
      // Moved or removed between listing and reading, most likely by a sync that is running.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      found = { ok: false, errors: [`Could not read the file: ${(err as NodeJS.ErrnoException).code ?? "unknown error"}`] };
    }
    if (!found.ok) rejected.push({ file: basename(file), errors: found.errors });
    else if (appliedInFull(db, found.batch_id)) alreadyDone++;
    else {
      for (const a of found.accounts) accounts.add(a);
      ready.push({ file: basename(file), batch_id: found.batch_id, source: found.source, created_at: found.created_at, accounts: found.accounts.length, transactions: found.transactions, balances: found.balances, holdings: found.holdings });
    }
  }
  return {
    batches: ready.length, accounts: accounts.size,
    transactions: ready.reduce((n, r) => n + r.transactions, 0), balances: ready.reduce((n, r) => n + r.balances, 0), holdings: ready.reduce((n, r) => n + r.holdings, 0),
    ready, rejected, already_applied: alreadyDone,
  };
}

/**
 * Applies every batch waiting in the inbox, oldest first (their names start with the time they
 * were made), and moves each to processed/ or failed/. A dry run moves nothing and makes no folders.
 */
export function syncInbox(db: Db, dryRun = false, bootstrap?: Bootstrap, dir: string = inboxDir()): SyncResult[] {
  // A real run moves files as it goes, so only one may be at it; a dry run touches nothing.
  return dryRun ? workInbox(db, dir, true, bootstrap) : withSyncLock(() => workInbox(db, dir, false, bootstrap), dir);
}

function workInbox(db: Db, dir: string, dryRun: boolean, bootstrap?: Bootstrap): SyncResult[] {
  if (!dryRun) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const results: SyncResult[] = [];
  // In a dry run every file's work is kept until the last one has been looked at, then all of it
  // is taken back: a second batch is judged against what the first would have done.
  if (dryRun) db.exec("BEGIN");
  try {
    for (const file of batchFiles(dir)) {
      const result = applyFile(db, file, { dryRun, undo: false, bootstrap, skipApplied: true });
      results.push(result);
      if (!dryRun) putAway(file, join(dir, result.ok ? "processed" : "failed"), result.ok ? undefined : result.errors);
    }
  } finally {
    if (dryRun) db.exec("ROLLBACK");
  }
  return results;
}

/** The run that applied this batch with nothing left over for unlinked accounts, if there was one: such a batch has no more to give. */
function appliedInFull(db: Db, batchId: string): { source: string; created_at: string } | null {
  const run = db.prepare("SELECT source, created_at, counts FROM sync_runs WHERE batch_id = ? AND status = 'applied' ORDER BY id DESC LIMIT 1").get(batchId) as { source: string; created_at: string; counts: string | null } | undefined;
  if (!run?.counts) return null;
  return (JSON.parse(run.counts) as SyncCounts).unknown_accounts.length ? null : { source: run.source, created_at: run.created_at };
}

/**
 * Goes back over the batches already put away, for after an account has been linked: the rows
 * they held for it were reported at the time and not stored. Older batches only fill gaps, and
 * none of them brings back a feed account that has been forgotten since.
 */
export function reapplyProcessed(db: Db, dryRun = false, dir: string = inboxDir()): SyncResult[] {
  return batchFiles(join(dir, "processed")).map((file) => applyFile(db, file, { dryRun, undo: dryRun, again: true }));
}

/**
 * Batches that have been dealt with stay in processed/ and failed/, readable only by you, and
 * each holds everything the feed sent. This lists the ones last written more than `days` days
 * ago and, when `apply` is set, deletes them. Nothing in the database depends on them; only
 * `fin sync reapply` reads them again.
 */
export function pruneInbox(days: number, apply = false): { file: string; age_days: number }[] {
  if (!Number.isInteger(days) || days < 0) throw new Error("Give --older-than a whole number of days.");
  const now = Date.now();
  const old: { file: string; age_days: number }[] = [];
  for (const sub of ["processed", "failed"]) {
    const dir = join(inboxDir(), sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      // Only what sync itself puts here, and never through a link to somewhere else.
      if (!info.isFile() || !/\.json(\.error\.txt)?$/.test(name)) continue;
      const age = Math.floor((now - info.mtimeMs) / 86_400_000);
      if (age < days) continue;
      old.push({ file: `${sub}/${name}`, age_days: age });
      if (apply) unlinkSync(path);
    }
  }
  return old;
}

// ---------------------------------------------------------------------------------------
// Status and reviews

export interface Review {
  id: number; kind: "not_seen" | "changed"; state: string; noted_at: string; account: string;
  posted_on: string; amount_cents: number; description: string;
  feed: { posted_on: string; amount_cents: number; description: string } | null;
}

export function openReviews(db: Db): Review[] {
  const rows = db.prepare(
    `SELECT r.id, r.kind, r.state, r.noted_at, r.detail, a.name AS account, t.posted_on, t.amount_cents, t.description
     FROM sync_reviews r JOIN transactions t ON t.id = r.transaction_id JOIN accounts a ON a.id = t.account_id
     WHERE r.state = 'open' ORDER BY t.posted_on DESC, r.id DESC`,
  ).all() as unknown as (Omit<Review, "feed"> & { detail: string | null })[];
  return rows.map(({ detail, ...r }) => ({ ...r, feed: detail ? (JSON.parse(detail) as Review["feed"]) : null }));
}

/** Settles a review by leaving the transaction as it is. */
export function dismissReview(db: Db, id: number): boolean {
  return Number(db.prepare("UPDATE sync_reviews SET state = 'dismissed' WHERE id = ? AND state = 'open'").run(id).changes) > 0;
}

/** When each source last synced, what is waiting on a person, and what last went wrong. */
export function syncStatus(db: Db) {
  const sources = db.prepare(
    `SELECT source, MAX(applied_at) AS applied_at, MAX(created_at) AS batch_created_at, COUNT(*) AS batches
     FROM sync_runs WHERE status = 'applied' GROUP BY source ORDER BY source`,
  ).all() as { source: string; applied_at: string; batch_created_at: string; batches: number }[];
  const failed = db.prepare(
    `SELECT file, applied_at, errors FROM sync_runs
     WHERE status = 'failed' AND id > COALESCE((SELECT MAX(id) FROM sync_runs WHERE status = 'applied'), 0) ORDER BY id DESC LIMIT 5`,
  ).all() as { file: string | null; applied_at: string; errors: string | null }[];
  const accounts = feedAccounts(db);
  return {
    sources,
    linked: accounts.filter((a) => a.account_id !== null).length,
    unlinked: accounts.filter((a) => a.account_id === null).map((a) => ({ source: a.source, source_account_id: a.source_account_id, institution: a.institution, name: a.name, class: a.class })),
    open_reviews: Number((db.prepare("SELECT COUNT(*) AS n FROM sync_reviews WHERE state = 'open'").get() as { n: number }).n),
    failed_since_last_sync: failed.map((f) => ({ file: f.file, at: f.applied_at, errors: f.errors ? (JSON.parse(f.errors) as string[]) : [] })),
  };
}
