// What the MCP server's `query` tool can read, and what `describe_schema` says there is: the tables
// and columns listed here, and nothing else. A table or a column that is not listed is out of reach,
// and so is any that a later migration adds, until somebody adds it to this list.
//
// This is held by SQLite and not by looking at the SQL. Node's SQLite (22) has no authorizer, and views
// beside the real tables would hide nothing, since `main.sync_reviews` would still name the table. So a
// query never meets the household's database at all. What is listed is copied into an empty database in
// memory, the file is closed, and the query runs against the copy. However it is written (a subquery, a
// CTE, an alias, a join), there is no such table or column there to be found.
import { DatabaseSync } from "node:sqlite";
import { type Db, openCurrent } from "./db.ts";

/** A column's name, what it is in the copy, and a word on it where the name does not say enough. */
type Column = readonly [name: string, type: string, note?: string];
interface Table { name: string; about: string; columns: readonly Column[] }

const ID: Column = ["id", "INTEGER PRIMARY KEY"];
const ACCOUNT: Column = ["account_id", "INTEGER", "accounts.id"];

/**
 * The list. Left out on purpose: `notes` everywhere (free text, where anything may have been typed), the
 * feed's own ids, and the tables that are Hearth's housekeeping: what was answered about a recurring item, bank sync (`sync_reviews` with its
 * `detail`, `sync_runs`, the `feed_` tables, `account_links`), `settings`, and how files are imported.
 */
export const MCP_TABLES: readonly Table[] = [
  { name: "people", about: "Who the household is. The first person entered is 'self'; everyone else's relationship is to them.",
    columns: [ID, ["name", "TEXT COLLATE NOCASE"], ["birth_year", "INTEGER"], ["relationship", "TEXT", "self, spouse, domestic_partner, partner, dependent, other"]] },
  { name: "accounts", about: "Every account, open and closed.",
    columns: [ID, ["name", "TEXT COLLATE NOCASE"], ["institution", "TEXT"], ["type", "TEXT", "checking, brokerage, 401k, hsa, loan, ..."], ["class", "TEXT", "asset or liability"],
      ["tax_treatment", "TEXT", "taxable, pre_tax, roth, hsa, none"], ["owner", "TEXT", "a person's name, or 'joint'"], ["closed_on", "TEXT"], ["created_at", "TEXT"]] },
  { name: "balance_snapshots", about: "One balance per account per day. Liabilities are the positive amount owed.",
    columns: [ID, ACCOUNT, ["as_of", "TEXT", "YYYY-MM-DD"], ["balance_cents", "INTEGER"], ["source", "TEXT"], ["recorded_at", "TEXT"]] },
  { name: "holdings", about: "Positions. The current one is the latest row per account and symbol; a value of 0 means it was sold.",
    columns: [ID, ACCOUNT, ["as_of", "TEXT"], ["symbol", "TEXT"], ["quantity", "REAL"], ["value_cents", "INTEGER"], ["cost_basis_cents", "INTEGER"], ["asset_class", "TEXT", "us_stock, intl_stock, bond, cash, employer_stock, ..."]] },
  { name: "vesting", about: "Shares promised but not vested yet. Never part of net worth, holdings or a balance.",
    columns: [ID, ACCOUNT, ["symbol", "TEXT"], ["vest_on", "TEXT"], ["shares", "REAL"]] },
  { name: "share_prices", about: "Prices typed in by hand, for valuing unvested shares.",
    columns: [["symbol", "TEXT PRIMARY KEY"], ["price_cents", "INTEGER"], ["as_of", "TEXT"]] },
  { name: "transactions", about: "Posted transactions. amount_cents is negative for money leaving the account.",
    columns: [ID, ACCOUNT, ["posted_on", "TEXT", "YYYY-MM-DD"], ["amount_cents", "INTEGER"], ["description", "TEXT", "as the bank wrote it"], ["category", "TEXT"], ["tax_tag", "TEXT", "business_expense, charitable, medical, ..."],
      ["source", "TEXT"], ["merchant_name", "TEXT", "from the bank feed"], ["feed_category", "TEXT"], ["feed_category_detail", "TEXT"], ["imported_at", "TEXT"]] },
  { name: "recurring_overrides", about: "Merchants whose kind was set by hand. merchant is the normalised description.",
    columns: [["merchant", "TEXT PRIMARY KEY"], ["kind", "TEXT", "bill, subscription, adhoc"]] },
  { name: "recurring_items", about: "The household's own list of bills and subscriptions. spending_breakdown works out from it when each is next due and what they come to.",
    columns: [ID, ["name", "TEXT"], ["merchant", "TEXT", "the normalised description, null when added by hand"], ["section", "TEXT", "bill or subscription"], ["amount_cents", "INTEGER", "positive, for each cadence"],
      ["cadence", "TEXT", "weekly, monthly, yearly"], ["next_charge_on", "TEXT", "a day it is due, which may have gone by: later ones are counted from it"], ["owner", "TEXT", "a person's name or 'joint', only when owner_set is 1"],
      ["owner_set", "INTEGER", "0: it belongs to whoever owns the account"], ACCOUNT, ["category", "TEXT"], ["status", "TEXT", "active, paused, cancelled, or dismissed: said not to be recurring, so not on the list"],
      ["origin", "TEXT", "detected or manual"], ["cancelled_on", "TEXT"]] },
  { name: "merchant_categories", about: "A category chosen for a merchant.",
    columns: [["merchant", "TEXT PRIMARY KEY"], ["category", "TEXT"]] },
  { name: "budgets", about: "What the household means to spend on a category in a month.",
    columns: [["category", "TEXT PRIMARY KEY COLLATE NOCASE"], ["monthly_cents", "INTEGER"], ["set_at", "TEXT"]] },
  { name: "charge_acks", about: "Unusual charges somebody has said are fine.",
    columns: [["transaction_id", "INTEGER PRIMARY KEY", "transactions.id"], ["acked_at", "TEXT"]] },
  { name: "income_sources", about: "An employer, client or business. RSU vests are events under the employer's w2 source.",
    columns: [ID, ["name", "TEXT COLLATE NOCASE"], ["kind", "TEXT", "w2, 1099, business, other"], ["owner", "TEXT"]] },
  { name: "income_events", about: "Pay as entered: gross, and what was withheld.",
    columns: [ID, ["source_id", "INTEGER", "income_sources.id"], ["paid_on", "TEXT"], ["type", "TEXT", "paycheck, bonus, rsu_vest, 1099_payment, business, other"], ["gross_cents", "INTEGER"],
      ["federal_withheld_cents", "INTEGER"], ["state_withheld_cents", "INTEGER"], ["social_security_cents", "INTEGER"], ["medicare_cents", "INTEGER"], ["sdi_cents", "INTEGER"],
      ["pretax_401k_cents", "INTEGER"], ["hsa_cents", "INTEGER"], ["symbol", "TEXT", "rsu_vest only"], ["shares", "REAL", "rsu_vest only"], ["net_cents", "INTEGER", "take-home, from a pay stub"],
      ["transaction_id", "INTEGER", "the deposit it explains"]] },
  { name: "stub_contributions", about: "What a pay stub says went into an account. Only a suggestion until state is 'applied'.",
    columns: [ID, ["event_id", "INTEGER", "income_events.id"], ["kind", "TEXT", "401k, hsa, rsu"], ["amount_cents", "INTEGER"], ["employer_cents", "INTEGER"], ACCOUNT, ["state", "TEXT", "suggested, applied, dismissed"]] },
  { name: "income_overrides", about: "Payers whose deposits were said to be recurring, one_off or not_income.",
    columns: [["payer", "TEXT PRIMARY KEY"], ["kind", "TEXT"]] },
  { name: "payer_sources", about: "Which income source a payer's deposits belong to.",
    columns: [["payer", "TEXT PRIMARY KEY"], ["source_id", "INTEGER", "income_sources.id"]] },
  { name: "tax_payments", about: "Estimated tax payments. tax_year is explicit because the Q4 payment lands in January.",
    columns: [ID, ["tax_year", "INTEGER"], ["jurisdiction", "TEXT", "federal or state"], ["paid_on", "TEXT"], ["amount_cents", "INTEGER"]] },
];

const createTable = ({ name, about, columns }: Table) =>
  `-- ${about}\nCREATE TABLE ${name} (\n${columns.map(([column, type, note], i) => `  ${column} ${type}${i < columns.length - 1 ? "," : ""}${note ? `   -- ${note}` : ""}`).join("\n")}\n);`;

/** What `describe_schema` answers, and what the copy is made from: they cannot differ. */
export const mcpSchema = (): string => MCP_TABLES.map(createTable).join("\n\n");

/**
 * ATTACH is the one way from the copy back to a file, so every place SQLite has for an attached database
 * (10, as it is built) is taken up by an empty one. SQLite itself then refuses the next, whatever the text
 * of a query got past. Node 22 cannot set the limit itself; where it can, a limit of 0 would do this in one line.
 */
function closeToOtherFiles(db: Db): void {
  // 125 is the most SQLite can be built to allow.
  for (let i = 1; i <= 126; i++) {
    try {
      db.exec(`ATTACH ':memory:' AS taken_${i}`);
    } catch (err) {
      if (/^too many attached databases/.test((err as Error).message)) return;
      throw err;
    }
  }
  throw new Error("the query database could not be closed to other files");
}

/** A database in memory with what is listed above and nothing else, on a handle that may only query. The file is closed before it is handed over. */
export function openCurated(path?: string): Db {
  const copy = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    copy.exec(mcpSchema());
    const file = openCurrent(path);
    try {
      // One moment of the file for all of it, even if Hearth is writing meanwhile.
      file.exec("BEGIN");
      copy.exec("BEGIN");
      for (const { name, columns } of MCP_TABLES) {
        const names = columns.map(([column]) => column);
        const add = copy.prepare(`INSERT INTO ${name} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
        for (const row of file.prepare(`SELECT ${names.join(", ")} FROM main.${name}`).iterate()) add.run(...names.map((column) => row[column]!));
      }
      copy.exec("COMMIT");
    } finally {
      file.close();
    }
    closeToOtherFiles(copy);
    copy.exec("PRAGMA query_only = 1");
    return copy;
  } catch (err) {
    copy.close();
    throw err;
  }
}
