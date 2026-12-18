import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { notUndone } from "./as-one.ts";

export type Db = DatabaseSync;

/** FIN_DB overrides; otherwise the database lives outside the repo in the XDG data dir. */
export function dbPath(): string {
  if (process.env.FIN_DB) return process.env.FIN_DB;
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "home-finance", "finance.db");
}

// Append new entries; never edit an existing one. PRAGMA user_version tracks progress.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE accounts (
    id            INTEGER PRIMARY KEY,
    name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
    institution   TEXT,
    type          TEXT NOT NULL,   -- checking, brokerage, 401k, hsa, loan, ... (see ACCOUNT_TYPES)
    class         TEXT NOT NULL CHECK (class IN ('asset', 'liability')),
    tax_treatment TEXT NOT NULL CHECK (tax_treatment IN ('taxable', 'pre_tax', 'roth', 'hsa', 'none')),
    owner         TEXT NOT NULL DEFAULT 'joint',   -- a person's name, or 'joint'
    closed_on     TEXT,
    notes         TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- One balance per account per day. Liabilities are stored as the positive amount owed.
  CREATE TABLE balance_snapshots (
    id            INTEGER PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    as_of         TEXT NOT NULL,   -- YYYY-MM-DD
    balance_cents INTEGER NOT NULL,
    source        TEXT NOT NULL DEFAULT 'manual',
    recorded_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (account_id, as_of)
  );

  -- Position-level detail for investment accounts. The current position is the latest
  -- row per (account, symbol); record a value of 0 when a position is sold.
  CREATE TABLE holdings (
    id               INTEGER PRIMARY KEY,
    account_id       INTEGER NOT NULL REFERENCES accounts(id),
    as_of            TEXT NOT NULL,
    symbol           TEXT NOT NULL,
    quantity         REAL,
    value_cents      INTEGER NOT NULL,
    cost_basis_cents INTEGER,
    asset_class      TEXT,   -- e.g. us_stock, intl_stock, bond, cash, employer_stock
    UNIQUE (account_id, as_of, symbol)
  );

  -- amount_cents is negative for money leaving the account, positive for money entering.
  CREATE TABLE transactions (
    id           INTEGER PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES accounts(id),
    posted_on    TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    description  TEXT NOT NULL,
    category     TEXT,
    tax_tag      TEXT,   -- e.g. business_expense, charitable, medical
    notes        TEXT,
    source       TEXT NOT NULL DEFAULT 'csv',
    dedupe_key   TEXT NOT NULL UNIQUE,
    imported_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX transactions_posted_on ON transactions (posted_on);
  CREATE INDEX transactions_account ON transactions (account_id, posted_on);

  -- An employer, client, or business. RSU vests are W-2 wages, so they are
  -- events under the employer's w2 source rather than a source of their own.
  CREATE TABLE income_sources (
    id    INTEGER PRIMARY KEY,
    name  TEXT NOT NULL UNIQUE COLLATE NOCASE,
    kind  TEXT NOT NULL CHECK (kind IN ('w2', '1099', 'business', 'other')),
    owner TEXT NOT NULL,
    notes TEXT
  );

  CREATE TABLE income_events (
    id                     INTEGER PRIMARY KEY,
    source_id              INTEGER NOT NULL REFERENCES income_sources(id),
    paid_on                TEXT NOT NULL,
    type                   TEXT NOT NULL CHECK (type IN ('paycheck', 'bonus', 'rsu_vest', '1099_payment', 'business', 'other')),
    gross_cents            INTEGER NOT NULL,
    federal_withheld_cents INTEGER NOT NULL DEFAULT 0,
    state_withheld_cents   INTEGER NOT NULL DEFAULT 0,
    social_security_cents  INTEGER NOT NULL DEFAULT 0,
    medicare_cents         INTEGER NOT NULL DEFAULT 0,
    sdi_cents              INTEGER NOT NULL DEFAULT 0,
    pretax_401k_cents      INTEGER NOT NULL DEFAULT 0,
    hsa_cents              INTEGER NOT NULL DEFAULT 0,
    symbol                 TEXT,   -- rsu_vest only
    shares                 REAL,   -- rsu_vest only
    notes                  TEXT
  );
  CREATE INDEX income_events_paid_on ON income_events (paid_on);

  -- Estimated tax payments. tax_year is explicit because the Q4 payment lands in January.
  CREATE TABLE tax_payments (
    id           INTEGER PRIMARY KEY,
    tax_year     INTEGER NOT NULL,
    jurisdiction TEXT NOT NULL CHECK (jurisdiction IN ('federal', 'state')),
    paid_on      TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    notes        TEXT
  );
  `,
  `
  -- Corrections to the automatic bill / subscription / ad hoc classification.
  -- merchant is the normalised description (see merchantKey in spending.ts).
  CREATE TABLE recurring_overrides (
    merchant TEXT PRIMARY KEY,
    kind     TEXT NOT NULL CHECK (kind IN ('bill', 'subscription', 'adhoc'))
  );
  `,
  `
  -- How each account's CSV exports are read: which column is which, which line the header is
  -- on, and so on. Saved after an import so the next file from the same place needs no setup.
  -- An account can have one for its transaction exports and one for its positions exports.
  CREATE TABLE import_profiles (
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    kind       TEXT NOT NULL CHECK (kind IN ('transactions', 'positions')),
    options    TEXT NOT NULL,   -- JSON; see CsvProfile in import-csv.ts and PositionsProfile in import-positions.ts
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (account_id, kind)
  );
  `,
  `
  -- Setup steps someone chose not to do for an account, such as uploading positions for a
  -- plan with no export. A skipped step stops being asked for; the upload itself stays available.
  CREATE TABLE setup_skips (
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    step       TEXT NOT NULL CHECK (step IN ('transactions', 'positions', 'vesting')),
    PRIMARY KEY (account_id, step)
  );

  -- Shares promised but not yet yours (unvested RSUs): one row per stock and vest date in an
  -- account. They are potential, never part of net worth, and are kept out of holdings and
  -- balances entirely. A row whose date has passed simply stops being counted.
  CREATE TABLE vesting (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    symbol     TEXT NOT NULL,
    vest_on    TEXT NOT NULL,
    shares     REAL NOT NULL CHECK (shares > 0),
    UNIQUE (account_id, symbol, vest_on)
  );

  -- A share price typed in by hand, for valuing unvested shares of a stock that no account
  -- holds with a share count. A newer price worked out from holdings takes precedence.
  CREATE TABLE share_prices (
    symbol      TEXT PRIMARY KEY,
    price_cents INTEGER NOT NULL CHECK (price_cents > 0),
    as_of       TEXT NOT NULL
  );
  `,
  `
  -- Who this household tracks. Accounts and income sources name their owner by a person's
  -- name, or 'joint'. The first person entered is 'self'; everyone else's relationship is to
  -- them, and is kept because it decides how the household can file its taxes. birth_year is
  -- for rules that go by age.
  CREATE TABLE people (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (name <> 'joint' COLLATE NOCASE),
    birth_year   INTEGER,
    relationship TEXT NOT NULL CHECK (relationship IN ('self', 'spouse', 'domestic_partner', 'partner', 'dependent', 'other'))
  );
  `,
  `
  -- Whether money coming in from a payer is recurring income, a one-off, or not income at all
  -- (a transfer between your own accounts, a refund). payer is the normalised description, as
  -- in recurring_overrides. Without a row here the answer is inferred.
  CREATE TABLE income_overrides (
    payer TEXT PRIMARY KEY,
    kind  TEXT NOT NULL CHECK (kind IN ('recurring', 'one_off', 'not_income'))
  );

  -- A category chosen for a merchant. It is written onto the merchant's existing transactions
  -- when it is set, and onto new ones as they are imported, whatever the bank's file says.
  CREATE TABLE merchant_categories (
    merchant TEXT PRIMARY KEY,
    category TEXT NOT NULL
  );
  `,
  `
  -- Which entered income source a payer's bank deposits belong to, so pay that is both entered
  -- by hand and seen arriving in the bank is counted once. Without a row here the two are
  -- matched by name; a row with no source says the payer belongs to none of them.
  CREATE TABLE payer_sources (
    payer     TEXT PRIMARY KEY,
    source_id INTEGER REFERENCES income_sources(id) ON DELETE CASCADE
  );
  `,
  `
  -- A pay stub belongs to one bank deposit: the event carries the stub's take-home figure and
  -- the deposit it explains, so two paychecks in a month are two events, each tied to its own
  -- deposit. Events entered without a deposit (from the command line) leave both empty.
  ALTER TABLE income_events ADD COLUMN net_cents INTEGER;
  ALTER TABLE income_events ADD COLUMN transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL;
  CREATE UNIQUE INDEX income_events_transaction ON income_events (transaction_id) WHERE transaction_id IS NOT NULL;

  -- Deposits for which there is no pay stub to add, so they stop being asked about.
  CREATE TABLE stub_skips (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE
  );
  `,
  `
  -- Where an income stream's payroll contributions go: its 401(k), its HSA, the brokerage its
  -- vested shares land in. Remembered so the next pay stub can suggest the same account.
  CREATE TABLE source_accounts (
    source_id  INTEGER NOT NULL REFERENCES income_sources(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('401k', 'hsa', 'rsu')),
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    PRIMARY KEY (source_id, kind)
  );

  -- What a pay stub says went into an account: your part and the employer's together. It is
  -- only ever a suggestion until someone accepts it; state says what became of it.
  CREATE TABLE stub_contributions (
    id             INTEGER PRIMARY KEY,
    event_id       INTEGER NOT NULL REFERENCES income_events(id) ON DELETE CASCADE,
    kind           TEXT NOT NULL CHECK (kind IN ('401k', 'hsa', 'rsu')),
    amount_cents   INTEGER NOT NULL,
    employer_cents INTEGER NOT NULL DEFAULT 0,
    account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    state          TEXT NOT NULL DEFAULT 'suggested' CHECK (state IN ('suggested', 'applied', 'dismissed')),
    UNIQUE (event_id, kind)
  );
  `,
  `
  -- Pay stubs saved before contributions were tracked: suggest what they recorded going into
  -- the 401(k) and HSA (your part only; an employer match was not kept back then).
  INSERT OR IGNORE INTO stub_contributions (event_id, kind, amount_cents)
    SELECT id, '401k', pretax_401k_cents FROM income_events WHERE transaction_id IS NOT NULL AND pretax_401k_cents > 0;
  INSERT OR IGNORE INTO stub_contributions (event_id, kind, amount_cents)
    SELECT id, 'hsa', hsa_cents FROM income_events WHERE transaction_id IS NOT NULL AND hsa_cents > 0;
  `,
  `
  -- Bank sync. Batches of feed data arrive as files and are applied by "fin sync" (see sync.ts).
  -- A feed row is known by the feed's own id for it; what the feed said about it rides along
  -- without replacing anything Hearth keys on.
  ALTER TABLE transactions ADD COLUMN source_txn_id TEXT;
  ALTER TABLE transactions ADD COLUMN merchant_name TEXT;
  ALTER TABLE transactions ADD COLUMN feed_category TEXT;
  ALTER TABLE transactions ADD COLUMN feed_category_detail TEXT;
  CREATE UNIQUE INDEX transactions_source_txn ON transactions (source, source_txn_id) WHERE source_txn_id IS NOT NULL;

  -- Every account a feed has mentioned, so they can be listed for linking. Opaque ids and
  -- names only: no account numbers, in whole or in part.
  CREATE TABLE feed_accounts (
    source            TEXT NOT NULL,
    source_account_id TEXT NOT NULL,
    institution       TEXT,
    name              TEXT,
    class             TEXT NOT NULL CHECK (class IN ('cash', 'liability', 'investment')),
    type              TEXT,
    subtype           TEXT,
    seen_at           TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, source_account_id)
  );

  -- A feed account tied, by hand, to one of Hearth's. An account takes its transactions from
  -- one place at a time: CSV files before cutover_on, the feed from that day on. NULL means
  -- there was nothing before, so the feed supplies everything.
  CREATE TABLE account_links (
    source            TEXT NOT NULL,
    source_account_id TEXT NOT NULL,
    account_id        INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
    cutover_on        TEXT,
    linked_at         TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, source_account_id)
  );

  -- The name a holding goes by here when the feed gives it no ticker, kept so it stays put.
  CREATE TABLE feed_securities (
    source             TEXT NOT NULL,
    source_security_id TEXT NOT NULL,
    symbol             TEXT NOT NULL,
    PRIMARY KEY (source, source_security_id)
  );

  -- Additions and corrections to the built-in feed category map. A NULL category means
  -- "known, and deliberately left uncategorised".
  CREATE TABLE feed_category_map (
    feed_category TEXT PRIMARY KEY,
    category      TEXT
  );

  -- One row per batch applied or refused, so the app can say when it last synced and why not.
  CREATE TABLE sync_runs (
    id         INTEGER PRIMARY KEY,
    batch_id   TEXT,
    source     TEXT,
    created_at TEXT,            -- when the batch was made, by its own account
    applied_at TEXT NOT NULL DEFAULT (datetime('now')),
    file       TEXT,
    status     TEXT NOT NULL CHECK (status IN ('applied', 'failed')),
    counts     TEXT,            -- JSON
    errors     TEXT             -- JSON array of messages
  );
  CREATE INDEX sync_runs_batch ON sync_runs (batch_id);

  -- Things a batch disagreed with that are left for a person to settle: a row the feed no
  -- longer lists, or one whose date, amount or description it now reports differently.
  -- The transaction itself is never touched.
  CREATE TABLE sync_reviews (
    id             INTEGER PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN ('not_seen', 'changed')),
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    run_id         INTEGER REFERENCES sync_runs(id) ON DELETE SET NULL,
    detail         TEXT,        -- JSON: what the feed says now, for 'changed'
    state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'dismissed', 'resolved')),
    noted_at       TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (kind, transaction_id)
  );
  `,
  `
  -- Choices about how Hearth itself behaves, one row each. 'bank_sync' is 'manual' (ask before
  -- applying what is waiting in the inbox) or 'on_open' (apply it when the app is opened).
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  -- What the household means to spend on a category in a month, typed in by a person. Nothing is
  -- entered here by Hearth itself. Capitals don't make a different category, and a category is
  -- matched to transactions by name, so renaming it there leaves its budget behind.
  CREATE TABLE budgets (
    category      TEXT PRIMARY KEY COLLATE NOCASE,
    monthly_cents INTEGER NOT NULL CHECK (monthly_cents > 0),
    set_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  `
  -- Unusual charges somebody has looked at and said are fine, so that they are not brought up again.
  -- The mark is on one transaction and says nothing about the merchant's others. The transaction
  -- itself is not changed by it.
  CREATE TABLE charge_acks (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    acked_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  `
  -- What renews: the bills and subscriptions the household has said are theirs. Hearth suggests them from
  -- past charges and adds none by itself. Charges are matched to an item by merchant (and account) when it is
  -- read, so no transaction is linked or changed. One that was turned down stays, as 'dismissed', so that it
  -- is not suggested again.
  CREATE TABLE recurring_items (
    id             INTEGER PRIMARY KEY,
    name           TEXT NOT NULL,
    merchant       TEXT,        -- as merchantKey writes it; NULL for one added by hand with no charges yet
    section        TEXT NOT NULL CHECK (section IN ('bill', 'subscription')),
    amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
    cadence        TEXT NOT NULL CHECK (cadence IN ('weekly', 'monthly', 'yearly')),
    next_charge_on TEXT,        -- YYYY-MM-DD, a day it is due; later ones are counted from it
    charged_through TEXT,       -- its latest charge when that day was given: only a later one can be the charge that was due
    owner          TEXT,        -- a name from people, or 'joint'; only when owner_set is 1
    owner_set      INTEGER NOT NULL DEFAULT 0 CHECK (owner_set IN (0, 1)), -- 0: whoever owns the account that pays it
    account_id     INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    category       TEXT,
    status         TEXT NOT NULL CHECK (status IN ('active', 'paused', 'cancelled', 'dismissed')),
    origin         TEXT NOT NULL CHECK (origin IN ('detected', 'manual')),
    cancelled_on   TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT         -- NULL until somebody changes it
  );
  -- A merchant is on the list once for each account that pays it. COALESCE, because SQLite never takes one NULL for another.
  CREATE UNIQUE INDEX recurring_items_merchant ON recurring_items (merchant, COALESCE(account_id, 0)) WHERE merchant IS NOT NULL;

  -- What somebody answered when an item was asked about, one row to an item and a question. For a price,
  -- the amount it was about: the same price is not asked about again, and a later one is.
  CREATE TABLE recurring_nudges (
    item_id      INTEGER NOT NULL REFERENCES recurring_items(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL CHECK (kind IN ('price_change', 'unused', 'duplicate')),
    decision     TEXT NOT NULL CHECK (decision IN ('accepted', 'kept', 'dismissed', 'snoozed')),
    amount_cents INTEGER,
    snooze_until TEXT,
    decided_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, kind)
  );
  `,
  `
  -- Feed accounts somebody has said are no longer used, so that going back over old batches does not list
  -- them again. An id is here or in feed_accounts, never in both: a new batch that mentions it moves it back.
  CREATE TABLE forgotten_feed_accounts (
    source            TEXT NOT NULL,
    source_account_id TEXT NOT NULL,
    forgotten_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, source_account_id)
  );
  `,
  `
  -- What an undo has to bring to take back a change, kept beside what it changed: see src/receipt.ts. An
  -- answer with no row here was given by hand, or has been changed since, and no undo can touch it.
  CREATE TABLE income_override_receipts (
    payer   TEXT PRIMARY KEY REFERENCES income_overrides(payer) ON DELETE CASCADE,
    receipt TEXT NOT NULL    -- the same one for every answer given in one press
  );

  -- The last change to an item on the Recurring list, and what there was before it: undoing puts that back,
  -- and takes none of it from the request.
  CREATE TABLE recurring_undos (
    item_id INTEGER PRIMARY KEY REFERENCES recurring_items(id) ON DELETE CASCADE,
    receipt TEXT NOT NULL,
    was     TEXT NOT NULL,   -- JSON: the rows of recurring_items and recurring_nudges that the change replaced
    became  TEXT NOT NULL    -- JSON: the item's own rows as the change left them. If they are not that now, it is too late to undo
  );
  `,
  `
  -- The last change to a category's budget, and the row of budgets there was before it, or nulls if there was
  -- none. It is tied to no row of budgets, because removing a budget can be undone as well. Only the latest few
  -- are kept (src/budgets.ts). What the change left there is kept too: if it is not that now, it is too late to undo.
  CREATE TABLE budget_undos (
    category             TEXT PRIMARY KEY COLLATE NOCASE,
    receipt              TEXT NOT NULL,
    was_category         TEXT,
    was_monthly_cents    INTEGER,
    was_set_at           TEXT,
    became_category      TEXT,
    became_monthly_cents INTEGER,
    became_set_at        TEXT
  );
  `,
];

/** The schema version this Hearth makes: how many migrations it knows. It opens no database with a higher one. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** A database changed by a later release, which this one doesn't understand. Hearth won't start on it. */
export class SchemaNewer extends Error {
  readonly version: number;
  constructor(version: number) {
    super(`This database has schema version ${version}, and this Hearth knows only up to ${SCHEMA_VERSION}: a later release changed it. Nothing was changed. Run that release, or put back the backup made before it (docs/self-hosting.md, "Upgrading, and going back").`);
    this.version = version;
  }
}

/** Throws unless the database is one this Hearth knows, or older. Before anything else reads or changes it. */
function notNewer(db: Db): void {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version > SCHEMA_VERSION) throw new SchemaNewer(user_version);
}

function migrate(db: Db): void {
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = user_version; v < SCHEMA_VERSION; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

/** Columns that were added to a migration before it was released. A database made by a version in between has the number of migrations and not the column. */
const ADDED_LATE = [["recurring_undos", "became"], ["budget_undos", "became_set_at"]] as const;
function checkWhole(db: Db): void {
  for (const [table, column] of ADDED_LATE) {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (columns.length > 0 && !columns.includes(column)) throw new Error(`This database was made by an unfinished version of Hearth: ${table} has no ${column}. Nothing was changed. Use a copy from before that version.`);
  }
}

/** Opens (creating and migrating if needed) the read-write database. Owner-only permissions. */
export function openDb(path = dbPath()): Db {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { allowExtension: false });
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  try {
    // Both checks before anything is done to the file, its mode included: a refused open changes nothing.
    notNewer(db);
    checkWhole(db); // before anything is added to it
    chmodSync(path, 0o600);
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * A handle SQLite itself refuses writes on, twice over: the file is opened read-only, and the
 * connection is told it may only query. The MCP server only ever holds one of these.
 */
export function openReadOnly(path = dbPath()): Db {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = 1;");
  return db;
}

/**
 * The same read-only handle, for whoever may not bring the database up to date: it is refused unless the
 * database is there and has had every migration this Hearth knows. Nothing is created or changed either way.
 */
export function openCurrent(path = dbPath()): Db {
  if (!existsSync(path)) throw new Error("no database yet, start Hearth");
  const db = openReadOnly(path);
  try {
    notNewer(db);
    if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version < SCHEMA_VERSION) throw new Error("schema behind, start Hearth");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export function inTransaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { notUndone(db); } // the first error is the one to hear about
    throw err;
  }
}
