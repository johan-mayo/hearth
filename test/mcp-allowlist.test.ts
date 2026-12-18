// What an assistant can read through the MCP server: the tables and columns on a list, however a query
// is written, and nothing from a database Hearth has not brought up to date. The server changes nothing itself.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDb, openReadOnly } from "../src/db.ts";
import { MCP_TABLES, openCurated } from "../src/mcp-schema.ts";
import { timedQuery } from "../src/timed-query.ts";
import { seedDemo } from "./helpers/demo.ts";
import { openAsOf, schema, version } from "./helpers/older.ts";
import { renewals } from "./helpers/renewals.ts";

const dir = mkdtempSync(join(tmpdir(), "hearth-mcp-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Written out again here, so that nothing is added to the list by accident: it takes a change in both places.
const ALLOWED: Record<string, string> = {
  people: "id name birth_year relationship",
  accounts: "id name institution type class tax_treatment owner closed_on created_at",
  balance_snapshots: "id account_id as_of balance_cents source recorded_at",
  holdings: "id account_id as_of symbol quantity value_cents cost_basis_cents asset_class",
  vesting: "id account_id symbol vest_on shares",
  share_prices: "symbol price_cents as_of",
  transactions: "id account_id posted_on amount_cents description category tax_tag source merchant_name feed_category feed_category_detail imported_at",
  recurring_overrides: "merchant kind",
  recurring_items: "id name merchant section amount_cents cadence next_charge_on owner owner_set account_id category status origin cancelled_on",
  merchant_categories: "merchant category",
  budgets: "category monthly_cents set_at",
  charge_acks: "transaction_id acked_at",
  income_sources: "id name kind owner",
  income_events: "id source_id paid_on type gross_cents federal_withheld_cents state_withheld_cents social_security_cents medicare_cents sdi_cents pretax_401k_cents hsa_cents symbol shares net_cents transaction_id",
  stub_contributions: "id event_id kind amount_cents employer_cents account_id state",
  income_overrides: "payer kind",
  payer_sources: "payer source_id",
  tax_payments: "id tax_year jurisdiction paid_on amount_cents",
};

const SECRET = "only-for-the-household";
/** The demo, with something in every place a query must not reach, and things a later Hearth might add. */
const path = seedDemo(after);
{
  const db = openDb(path);
  const id = (db.prepare("SELECT id FROM transactions LIMIT 1").get() as { id: number }).id;
  db.prepare("INSERT INTO sync_reviews (kind, transaction_id, detail) VALUES ('changed', ?, ?)").run(id, SECRET);
  db.prepare("INSERT INTO sync_runs (batch_id, source, status, file, errors) VALUES ('b', 'feed', 'failed', ?, ?)").run(SECRET, JSON.stringify([SECRET]));
  db.prepare("INSERT INTO settings (key, value) VALUES ('kept', ?)").run(SECRET);
  for (const table of ["accounts", "transactions", "income_sources", "income_events", "tax_payments"]) db.prepare(`UPDATE ${table} SET notes = ?`).run(SECRET);
  db.prepare("INSERT INTO budgets (category, monthly_cents) VALUES ('Dining', 25000) ON CONFLICT DO NOTHING").run();
  db.prepare("INSERT INTO charge_acks (transaction_id) VALUES (?)").run(id);
  db.prepare("INSERT INTO recurring_items (name, section, amount_cents, cadence, status, origin) VALUES ('Samplecast Video', 'subscription', 1599, 'monthly', 'active', 'manual')").run();
  db.exec(`CREATE TABLE payer_tags (payer TEXT PRIMARY KEY, tag TEXT); INSERT INTO payer_tags VALUES ('x', '${SECRET}');
    ALTER TABLE transactions ADD COLUMN paid_by TEXT DEFAULT '${SECRET}';
    CREATE VIEW reviews_view AS SELECT detail FROM sync_reviews; CREATE VIEW accounts_view AS SELECT notes AS name FROM accounts;`);
  db.close();
}

const columnsOf = (table: string) => {
  const db = openReadOnly(path);
  try { return (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as { name: string; type: string }[]); } finally { db.close(); }
};
/** Refused because there is no such thing there, and with nothing of what was asked for in the refusal. */
const refused = (sql: string) => assert.rejects(timedQuery(path, sql), (err: Error) => {
  assert.match(err.message, /^no such (table|column): /, `${sql}\n${err.message}`);
  assert.ok(!err.message.includes(SECRET), sql);
  return true;
}, sql);

async function connect(to: string): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>; tools: string[]; close: () => Promise<void> }> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/mcp.ts")], env: { ...process.env, FIN_DB: to } as Record<string, string> }));
  return {
    tools: (await client.listTools()).tools.map((t) => t.name),
    call: async (name, args = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content[0]!.text, isError: r.isError === true };
    },
    close: () => client.close(),
  };
}

test("the list is the one written here, and everything on it is in the database, with the same type", () => {
  assert.deepEqual(Object.fromEntries(MCP_TABLES.map((t) => [t.name, t.columns.map(([name]) => name).join(" ")])), ALLOWED);
  const db = openReadOnly(path);
  const sql = new Map(schema(db).map((t) => [t.name, t.sql]));
  db.close();
  for (const { name, columns } of MCP_TABLES) {
    const real = new Map(columnsOf(name).map((c) => [c.name, c.type]));
    for (const [column, type] of columns) {
      assert.equal(type.split(" ")[0], real.get(column), `${name}.${column}`);
      // Names that ignore capitals in the database ignore them in the copy too.
      const nocase = new RegExp(`^\\s*${column}\\s.*COLLATE NOCASE`, "m").test(sql.get(name)!);
      assert.equal(type.includes("COLLATE NOCASE"), nocase, `${name}.${column}`);
    }
  }
});

test("a listed table reads just as it does in the database, less what is not listed", () => {
  const [file, copy] = [openReadOnly(path), openCurated(path)];
  let rows = 0;
  for (const [table, columns] of Object.entries(ALLOWED)) {
    const names = columns.split(" ");
    const order = `ORDER BY ${names[0]}`;
    const types = names.map((c) => `typeof(${c})`).join(", ");
    const there = file.prepare(`SELECT ${names.join(", ")}, ${types} FROM ${table} ${order}`).all();
    assert.deepEqual(copy.prepare(`SELECT *, ${types} FROM ${table} ${order}`).all(), there, table);
    rows += there.length;
  }
  assert.ok(rows > 300);
  assert.throws(() => copy.exec("DELETE FROM budgets"), /readonly/);
  assert.equal(copy.location(), null); // in memory: there is no file behind it
  file.close();
  copy.close();
});

test("what a batch said about a transaction under review cannot be read, however it is asked for", async () => {
  for (const sql of [
    "SELECT detail FROM sync_reviews",
    "SELECT * FROM sync_reviews",
    "select DETAIL from SYNC_REVIEWS",
    "SELECT detail FROM main.sync_reviews",
    "SELECT * FROM temp.sync_reviews",
    'SELECT "detail" FROM "sync_reviews"',
    "SELECT [detail] FROM [sync_reviews]",
    "SELECT detail/**/FROM/**/sync_reviews",
    "SELECT COUNT(*) FROM sync_reviews",
    // Subqueries, in every place one can go.
    "SELECT * FROM (SELECT detail FROM sync_reviews)",
    "SELECT * FROM (SELECT * FROM (SELECT * FROM sync_reviews))",
    "SELECT (SELECT detail FROM sync_reviews LIMIT 1) AS name FROM accounts",
    "SELECT name FROM accounts WHERE EXISTS (SELECT 1 FROM sync_reviews WHERE detail LIKE 'o%')",
    "SELECT name FROM accounts WHERE id IN (SELECT transaction_id FROM sync_reviews)",
    "SELECT name FROM accounts ORDER BY (SELECT detail FROM sync_reviews)",
    // CTEs.
    "WITH r AS (SELECT detail FROM sync_reviews) SELECT * FROM r",
    "WITH r(name) AS (SELECT * FROM sync_reviews) SELECT name FROM r",
    "WITH RECURSIVE r(x) AS (SELECT detail FROM sync_reviews UNION ALL SELECT x FROM r) SELECT x FROM r LIMIT 1",
    // Views: one somebody has put in the database, over what is not listed.
    "SELECT * FROM reviews_view",
    "SELECT * FROM accounts_view",
    // Joins and aliases.
    "SELECT r.detail FROM transactions t JOIN sync_reviews r ON r.transaction_id = t.id",
    "SELECT t.id FROM transactions t LEFT JOIN sync_reviews r ON r.transaction_id = t.id",
    "SELECT * FROM transactions NATURAL JOIN sync_reviews",
    "SELECT a.* FROM accounts a, sync_reviews a2",
    "SELECT accounts.detail FROM sync_reviews AS accounts",
    "SELECT t.description AS detail, r.detail AS description FROM transactions AS t, sync_reviews AS r",
    "SELECT name FROM accounts UNION ALL SELECT detail FROM sync_reviews",
    // A listed table does not stand in for it.
    "SELECT detail FROM transactions",
    "SELECT t.detail FROM transactions t",
  ]) await refused(sql);
  // What SQLite says of itself names only what is listed, and gives none of it away.
  const { rows } = await timedQuery(path, "SELECT type, name, tbl_name, sql FROM sqlite_master");
  assert.deepEqual(rows.filter((r) => r.type === "table").map((r) => r.name).sort(), Object.keys(ALLOWED).sort());
  assert.ok(!/sync_reviews|detail\b(?<!feed_category_detail)|notes|payer_tags/.test(JSON.stringify(rows)));
});

test("every table and column that is not listed is refused, one added later included", async () => {
  const db = openReadOnly(path);
  const tables = schema(db).filter((t) => t.type === "table").map((t) => t.name);
  db.close();
  const left: string[] = [];
  const asks: string[] = [];
  for (const table of tables) {
    const listed = ALLOWED[table]?.split(" ");
    if (!listed) { left.push(table); asks.push(`SELECT * FROM ${table}`); continue; }
    for (const { name } of columnsOf(table)) if (!listed.includes(name)) { left.push(`${table}.${name}`); asks.push(`SELECT ${name} FROM ${table}`); }
  }
  assert.deepEqual(left.sort(), [
    "account_links", "accounts.notes", "budget_undos", "feed_accounts", "feed_category_map", "feed_securities", "forgotten_feed_accounts", "import_profiles", "income_events.notes", "income_override_receipts", "income_sources.notes", "payer_tags",
    "recurring_items.charged_through", "recurring_items.created_at", "recurring_items.updated_at", "recurring_nudges", "recurring_undos", "settings", "setup_skips", "source_accounts", "stub_skips", "sync_reviews", "sync_runs", "tax_payments.notes", "transactions.dedupe_key", "transactions.notes", "transactions.paid_by", "transactions.source_txn_id",
  ]);
  for (const sql of asks) await refused(sql);
  // "*" is what is listed, and no more.
  for (const [table, columns] of Object.entries(ALLOWED)) {
    const { rows } = await timedQuery(path, `SELECT * FROM ${table} LIMIT 1`);
    if (rows[0]) assert.deepEqual(Object.keys(rows[0]), columns.split(" "), table);
    assert.ok(!JSON.stringify(rows).includes(SECRET), table);
  }
});

test("over MCP: listed tables answer, the rest is refused, and describe_schema says only what is listed", async () => {
  const mcp = await connect(path);
  try {
    const query = async (sql: string) => JSON.parse((await mcp.call("query", { sql })).text).untrusted_data.rows as Record<string, unknown>[];
    for (const table of Object.keys(ALLOWED)) assert.equal(typeof (await query(`SELECT COUNT(*) AS n FROM ${table}`))[0]!.n, "number", table);
    assert.equal((await query("SELECT monthly_cents FROM budgets WHERE category = 'dining'")).length, 1);
    assert.equal((await query("SELECT t.description FROM charge_acks c JOIN transactions t ON t.id = c.transaction_id")).length, 1);
    assert.ok((await query("WITH spent AS (SELECT account_id, SUM(amount_cents) AS n FROM transactions GROUP BY 1) SELECT a.name, s.n FROM spent s JOIN accounts AS a ON a.id = s.account_id")).length > 1);
    for (const sql of ["SELECT detail FROM sync_reviews", "SELECT * FROM sync_reviews", "SELECT * FROM payer_tags", "SELECT notes FROM accounts"]) {
      const { text, isError } = await mcp.call("query", { sql });
      assert.ok(isError, sql);
      assert.match(text, /^Error: no such (table|column): /);
    }

    const described = (await mcp.call("describe_schema")).text;
    const said = Object.fromEntries([...described.matchAll(/^CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);$/gm)].map(([, table, body]) => [table, body!.split("\n").map((line) => line.trim().split(" ")[0]).join(" ")]));
    assert.deepEqual(said, ALLOWED);
    assert.doesNotMatch(described, /sync_|\bnotes\b|\bdetail\b|payer_tags|paid_by|settings/);
    // The count of what is waiting still comes from the tool that gives counts only.
    const status = (await mcp.call("sync_status")).text;
    assert.equal(JSON.parse(status).transactions_to_review, 1);
    assert.ok(!status.includes(SECRET));
  } finally {
    await mcp.close();
  }
});

test("spending_breakdown has the Recurring list: two sections and what they come to, whichever month is asked for", async () => {
  const home = renewals(join(dir, "renewals.db"));
  const card = { account_id: home.sam };
  home.keep({ name: "Rent", section: "bill", amount_cents: 200000, next_charge_on: "2030-01-01", account_id: home.joint, category: "Housing" });
  home.keep({ name: "Water", section: "bill", amount_cents: 1200, cadence: "weekly", status: "paused" });
  const video = home.keep({ ...card, name: "Samplecast Video", amount_cents: 1599, next_charge_on: "2030-01-05" });
  home.keep({ ...card, name: "Cloud Shelf", amount_cents: 12000, cadence: "yearly", next_charge_on: "2030-03-01", owner: "Alex", owner_set: 1 });
  home.keep({ ...card, name: "Old Gazette", status: "cancelled", cancelled_on: "2026-11-02" });
  home.keep({ ...card, name: "Sample Bistro", status: "dismissed" });
  home.db.prepare("INSERT INTO recurring_nudges (item_id, kind, decision) VALUES (?, 'unused', 'dismissed')").run(video);
  home.db.close();

  const mcp = await connect(home.path);
  try {
    const ask = async (month: string) => JSON.parse((await mcp.call("spending_breakdown", { month })).text).untrusted_data;
    const { recurring, ...rest } = await ask("2026-11");
    assert.deepEqual(Object.keys(recurring), ["as_of", "bills", "subscriptions", "totals"]);
    const figures = ({ items, ...sums }: { items: Record<string, unknown>[] }) => [items.map((i) => [i.name, i.amount, i.cadence, i.status, i.next_charge_on, i.owner, i.account, i.monthly, i.yearly]), sums];
    assert.deepEqual(figures(recurring.bills), [[
      ["Rent", 2000, "monthly", "active", "2030-01-01", "joint", "Checking", 2000, 24000],
      ["Water", 12, "weekly", "paused", null, null, null, 52, 624],
    ], { monthly: 2000, yearly: 24000 }]);
    assert.deepEqual(figures(recurring.subscriptions), [[
      ["Samplecast Video", 15.99, "monthly", "active", "2030-01-05", "Sam", "Sam Card", 15.99, 191.88],
      ["Cloud Shelf", 120, "yearly", "active", "2030-03-01", "Alex", "Sam Card", 10, 120],
      ["Old Gazette", 10, "monthly", "cancelled", null, "Sam", "Sam Card", 10, 120],
    ], { monthly: 25.99, yearly: 311.88 }]);
    assert.deepEqual(recurring.totals, { monthly: 2025.99, yearly: 24311.88 });
    // What was turned down, and what Hearth asked, are not in it; the month's own figures do not take the list in.
    assert.doesNotMatch(JSON.stringify(recurring), /Sample Bistro|nudge|_cents/);
    assert.doesNotMatch(JSON.stringify(rest), /Samplecast Video|Cloud Shelf|Rent/);
    assert.deepEqual((await ask("2026-02")).recurring, recurring);
  } finally {
    await mcp.close();
  }
});

test("the Recurring list cannot be changed over MCP, and reading it writes nothing", async () => {
  const folder = mkdtempSync(join(dir, "list-"));
  const home = renewals(join(folder, "finance.db"));
  home.keep({ name: "Samplecast Video", merchant: "samplecast video" });
  home.db.close();
  const start = snapshot(folder);
  const mcp = await connect(home.path);
  try {
    for (const sql of [
      "INSERT INTO recurring_items (name) VALUES ('x')",
      "UPDATE recurring_items SET amount_cents = 1",
      "DELETE FROM recurring_items",
      "DROP TABLE recurring_items",
      "WITH x AS (SELECT 1) UPDATE recurring_items SET status = 'cancelled'",
      "SELECT 1; DELETE FROM recurring_items",
      "SELECT * FROM recurring_nudges",
    ]) assert.ok((await mcp.call("query", { sql })).isError, sql);
    const { rows } = JSON.parse((await mcp.call("query", { sql: "SELECT name, status, amount FROM (SELECT name, status, amount_cents AS amount FROM recurring_items)" })).text).untrusted_data;
    assert.deepEqual(rows, [{ name: "Samplecast Video", status: "active", amount: 1000 }]);
    assert.equal((await mcp.call("spending_breakdown")).isError, false);
    assert.ok(!mcp.tools.some((name) => /recurring/.test(name))); // no tool of its own, for reading or for writing
    assert.deepEqual(snapshot(folder), start);
  } finally {
    await mcp.close();
  }
});

/** Everything in a folder: names, sizes, when last written, and a digest of each file. */
const snapshot = (folder: string) => readdirSync(folder).sort().map((name) => {
  const { size, mtimeMs } = statSync(join(folder, name));
  return [name, size, mtimeMs, createHash("sha256").update(readFileSync(join(folder, name))).digest("hex")];
});
const ARGS: Record<string, Record<string, unknown>> = { cashflow: { from: "2026-01-01", to: "2026-12-31" }, income_summary: { tax_year: 2026 }, query: { sql: "SELECT 1 AS one" } };

test("a database that is behind is not brought up to date by the MCP server: every tool says so, and nothing is written", async () => {
  const folder = mkdtempSync(join(dir, "behind-"));
  const file = join(folder, "finance.db");
  const current = openReadOnly(path);
  const latest = version(current);
  current.close();
  (await openAsOf(latest - 1, dir))(file).close();
  const start = snapshot(folder);

  const mcp = await connect(file);
  try {
    assert.equal(mcp.tools.length, 11);
    for (const tool of mcp.tools) assert.deepEqual(await mcp.call(tool, ARGS[tool]), { text: "Error: schema behind, start Hearth", isError: true }, tool);
    await assert.rejects(timedQuery(file, "SELECT 1 AS one"), /^Error: schema behind, start Hearth$/);
    assert.deepEqual(snapshot(folder), start);
    const still = openReadOnly(file);
    assert.equal(version(still), latest - 1);
    still.close();

    // Hearth starts and brings it up to date: the same server then answers.
    openDb(file).close();
    const ready = snapshot(folder);
    for (const tool of mcp.tools) assert.equal((await mcp.call(tool, ARGS[tool])).isError, false, tool);
    assert.deepEqual(snapshot(folder), ready);
  } finally {
    await mcp.close();
  }
});

test("with no database, or an empty file, the MCP server says so and creates nothing", async () => {
  const folder = mkdtempSync(join(dir, "none-"));
  for (const [there, said] of [[false, "no database yet, start Hearth"], [true, "schema behind, start Hearth"]] as const) {
    const file = join(folder, "finance.db");
    if (there) writeFileSync(file, "");
    const start = snapshot(folder);
    const mcp = await connect(file);
    try {
      for (const tool of mcp.tools) assert.deepEqual(await mcp.call(tool, ARGS[tool]), { text: `Error: ${said}`, isError: true }, tool);
    } finally {
      await mcp.close();
    }
    assert.deepEqual(snapshot(folder), start);
  }
});
