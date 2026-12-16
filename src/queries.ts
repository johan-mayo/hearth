// Read-only queries shared by the CLI and the MCP server. All money is integer cents.
// The arithmetic happens here, in SQL and plain code, so the model only has to interpret.
import type { Db } from "./db.ts";
import { today } from "./money.ts";

const FAR_FUTURE = "9999-12-31";

export interface AccountBalance {
  name: string;
  institution: string | null;
  type: string;
  class: "asset" | "liability";
  tax_treatment: string;
  owner: string;
  closed_on: string | null;
  balance_cents: number | null;
  balance_as_of: string | null;
}

export interface Person { id: number; name: string; birth_year: number | null; relationship: string }

/** The people in the household, the first one entered ('self') first. */
export const people = (db: Db) => db.prepare("SELECT id, name, birth_year, relationship FROM people ORDER BY id").all() as unknown as Person[];

/** Every account with its most recent balance (null if none recorded yet). */
export function listAccounts(db: Db): AccountBalance[] {
  return db
    .prepare(
      `SELECT a.name, a.institution, a.type, a.class, a.tax_treatment, a.owner, a.closed_on,
              s.balance_cents, s.as_of AS balance_as_of
       FROM accounts a
       LEFT JOIN balance_snapshots s ON s.id = (
         SELECT id FROM balance_snapshots WHERE account_id = a.id ORDER BY as_of DESC LIMIT 1)
       ORDER BY a.class, a.name`,
    )
    .all() as unknown as AccountBalance[];
}

/**
 * Net worth on a date. Each account contributes its latest balance on or before that
 * date, so accounts updated on different days still add up to a sensible total.
 * With `owner`, only that person's accounts (or only the joint ones, for 'joint') are counted.
 */
export function netWorth(db: Db, asOf: string = today(), owner?: string) {
  const accounts = db
    .prepare(
      `SELECT a.name, a.institution, a.type, a.class, a.tax_treatment, a.owner, a.closed_on,
              s.balance_cents, s.as_of AS balance_as_of
       FROM accounts a
       JOIN balance_snapshots s ON s.id = (
         SELECT id FROM balance_snapshots WHERE account_id = a.id AND as_of <= ? ORDER BY as_of DESC LIMIT 1)
       WHERE (a.closed_on IS NULL OR a.closed_on > ?) AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
       ORDER BY a.class, s.balance_cents DESC`,
    )
    .all(asOf, asOf, owner ?? null, owner ?? null) as unknown as (AccountBalance & { balance_cents: number })[];

  let assets = 0;
  let liabilities = 0;
  const byTax: Record<string, number> = {};
  for (const a of accounts) {
    if (a.class === "asset") {
      assets += a.balance_cents;
      byTax[a.tax_treatment] = (byTax[a.tax_treatment] ?? 0) + a.balance_cents;
    } else {
      liabilities += a.balance_cents;
    }
  }
  return {
    as_of: asOf,
    assets_cents: assets,
    liabilities_cents: liabilities,
    net_worth_cents: assets - liabilities,
    assets_by_tax_treatment_cents: byTax,
    accounts,
  };
}

/** Net worth at each date a balance was recorded, or at the last such date in each month. */
export function netWorthHistory(db: Db, opts: { from?: string; to?: string; interval?: "day" | "month"; owner?: string } = {}) {
  let dates = (
    db
      .prepare("SELECT DISTINCT as_of FROM balance_snapshots WHERE as_of BETWEEN ? AND ? ORDER BY as_of")
      .all(opts.from ?? "0000-01-01", opts.to ?? FAR_FUTURE) as { as_of: string }[]
  ).map((r) => r.as_of);
  if ((opts.interval ?? "month") === "month") {
    const lastInMonth = new Map<string, string>();
    for (const d of dates) lastInMonth.set(d.slice(0, 7), d);
    dates = [...lastInMonth.values()];
  }
  let previous: number | null = null;
  return dates.map((date) => {
    const { assets_cents, liabilities_cents, net_worth_cents } = netWorth(db, date, opts.owner);
    const change_cents: number | null = previous === null ? null : net_worth_cents - previous;
    previous = net_worth_cents;
    return { date, assets_cents, liabilities_cents, net_worth_cents, change_cents };
  });
}

/** Money in and out over a period, grouped by category or by month. */
export function cashflow(db: Db, opts: { from: string; to: string; groupBy?: "category" | "month" }) {
  const key = opts.groupBy === "month" ? "substr(posted_on, 1, 7)" : "COALESCE(category, 'uncategorized')";
  return db
    .prepare(
      `SELECT ${key} AS ${opts.groupBy === "month" ? "month" : "category"},
              SUM(CASE WHEN amount_cents < 0 THEN -amount_cents ELSE 0 END) AS outflow_cents,
              SUM(CASE WHEN amount_cents > 0 THEN amount_cents ELSE 0 END) AS inflow_cents,
              COUNT(*) AS transactions
       FROM transactions
       WHERE posted_on BETWEEN ? AND ?
       GROUP BY 1
       ORDER BY ${opts.groupBy === "month" ? "1" : "outflow_cents DESC"}`,
    )
    .all(opts.from, opts.to);
}

export function listTransactions(
  db: Db,
  opts: { from?: string; to?: string; account?: string; search?: string; limit?: number } = {},
) {
  return db
    .prepare(
      `SELECT t.posted_on, a.name AS account, t.amount_cents, t.description, t.category, t.tax_tag
       FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.posted_on BETWEEN ? AND ?
         AND (? IS NULL OR a.name = ?)
         AND (? IS NULL OR t.description LIKE '%' || ? || '%')
       ORDER BY t.posted_on DESC, t.id DESC
       LIMIT ?`,
    )
    .all(
      opts.from ?? "0000-01-01", opts.to ?? FAR_FUTURE,
      opts.account ?? null, opts.account ?? null,
      opts.search ?? null, opts.search ?? null,
      Math.min(opts.limit ?? 100, 500),
    );
}

/** Current positions across all open accounts, with each one's share of the portfolio. */
export function allocation(db: Db, asOf: string = today(), owner?: string) {
  const rows = db
    .prepare(
      `WITH latest AS (
         SELECT account_id, symbol, MAX(as_of) AS as_of FROM holdings WHERE as_of <= ? GROUP BY account_id, symbol)
       SELECT h.symbol, MAX(h.asset_class) AS asset_class, SUM(h.quantity) AS quantity,
              SUM(h.value_cents) AS value_cents, SUM(h.cost_basis_cents) AS cost_basis_cents,
              group_concat(a.name, ', ') AS accounts, MIN(h.as_of) AS oldest_as_of
       FROM holdings h
       JOIN latest l ON l.account_id = h.account_id AND l.symbol = h.symbol AND l.as_of = h.as_of
       JOIN accounts a ON a.id = h.account_id
       WHERE (a.closed_on IS NULL OR a.closed_on > ?) AND h.value_cents > 0 AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
       GROUP BY h.symbol
       ORDER BY value_cents DESC`,
    )
    .all(asOf, asOf, owner ?? null, owner ?? null) as unknown as {
      symbol: string; asset_class: string | null; quantity: number | null; value_cents: number;
      cost_basis_cents: number | null; accounts: string; oldest_as_of: string;
    }[];
  const holdingsTotal = rows.reduce((sum, r) => sum + r.value_cents, 0);
  const totalAssets = netWorth(db, asOf, owner).assets_cents;
  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
  return {
    holdings_total_cents: holdingsTotal,
    total_assets_cents: totalAssets,
    // Assets with a balance but no position detail (cash, a 401k entered as one number, a car).
    assets_without_position_detail_cents: totalAssets - holdingsTotal,
    positions: rows.map((r) => ({
      ...r,
      pct_of_holdings: pct(r.value_cents, holdingsTotal),
      pct_of_total_assets: pct(r.value_cents, totalAssets),
    })),
  };
}

/**
 * Shares that have not vested yet, as of a date. They are potential, not wealth: nothing here is
 * in net worth, holdings, or any balance. Each stock is valued at its latest known share price,
 * which comes from a holding that records a share count, or from a price typed in by hand,
 * whichever is newer (the typed one on the same day). With no price the value is null.
 */
export function unvested(db: Db, asOf: string = today(), owner?: string) {
  const vests = db
    .prepare(
      `SELECT v.id, v.account_id, a.name AS account, v.symbol, v.vest_on, v.shares
       FROM vesting v JOIN accounts a ON a.id = v.account_id
       WHERE v.vest_on > ? AND (a.closed_on IS NULL OR a.closed_on > ?) AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
       ORDER BY v.vest_on, v.symbol`,
    )
    .all(asOf, asOf, owner ?? null, owner ?? null) as unknown as { id: number; account_id: number; account: string; symbol: string; vest_on: string; shares: number }[];

  const held = db.prepare(
    `SELECT as_of, value_cents * 1.0 / quantity AS price FROM holdings
     WHERE symbol = ? AND as_of <= ? AND quantity > 0 AND value_cents > 0 ORDER BY as_of DESC LIMIT 1`);
  const typed = db.prepare("SELECT price_cents, as_of FROM share_prices WHERE symbol = ?");
  const prices = new Map<string, { price_cents: number; as_of: string; source: "holdings" | "manual" } | null>();
  for (const symbol of new Set(vests.map((v) => v.symbol))) {
    const h = held.get(symbol, asOf) as { as_of: string; price: number } | undefined;
    const t = typed.get(symbol) as { price_cents: number; as_of: string } | undefined;
    prices.set(symbol, h && (!t || h.as_of > t.as_of) ? { price_cents: Math.round(h.price), as_of: h.as_of, source: "holdings" } : t ? { ...t, source: "manual" } : null);
  }
  const value = (v: { symbol: string; shares: number }) => {
    const p = prices.get(v.symbol);
    return p ? Math.round(v.shares * p.price_cents) : null;
  };

  const symbols = [...prices].map(([symbol, price]) => {
    const mine = vests.filter((v) => v.symbol === symbol);
    const shares = mine.reduce((n, v) => n + v.shares, 0);
    return { symbol, shares, price_cents: price?.price_cents ?? null, price_as_of: price?.as_of ?? null, price_source: price?.source ?? null, value_cents: value({ symbol, shares }), next_vest_on: mine[0]!.vest_on, last_vest_on: mine.at(-1)!.vest_on };
  });
  return {
    as_of: asOf,
    // What the priced stocks come to. Stocks with no known price are left out of this figure and listed in `symbols` with a null value.
    total_cents: symbols.reduce((n, s) => n + (s.value_cents ?? 0), 0),
    unpriced: symbols.filter((s) => s.price_cents === null).map((s) => s.symbol),
    symbols,
    vests: vests.map((v) => ({ ...v, value_cents: value(v) })),
  };
}

/**
 * Income and withholding for a calendar tax year, by source and by person, plus estimated
 * payments. With `owner`, only that person's income; estimated payments are the household's
 * either way, since they are not recorded against a person.
 */
export function incomeSummary(db: Db, taxYear: number, owner?: string) {
  const sums = `COUNT(*) AS events,
     SUM(e.gross_cents) AS gross_cents,
     SUM(e.federal_withheld_cents) AS federal_withheld_cents,
     SUM(e.state_withheld_cents) AS state_withheld_cents,
     SUM(e.social_security_cents) AS social_security_cents,
     SUM(e.medicare_cents) AS medicare_cents,
     SUM(e.sdi_cents) AS sdi_cents,
     SUM(e.pretax_401k_cents) AS pretax_401k_cents,
     SUM(e.hsa_cents) AS hsa_cents`;
  const range = [`${taxYear}-01-01`, `${taxYear}-12-31`, owner ?? null, owner ?? null];
  const from = "FROM income_events e JOIN income_sources s ON s.id = e.source_id WHERE e.paid_on BETWEEN ? AND ? AND (? IS NULL OR s.owner = ? COLLATE NOCASE)";
  return {
    tax_year: taxYear,
    by_source: db.prepare(`SELECT s.name AS source, s.kind, s.owner, e.type, ${sums} ${from} GROUP BY s.id, e.type ORDER BY s.owner, s.name, e.type`).all(...range),
    by_owner: db.prepare(`SELECT s.owner, ${sums} ${from} GROUP BY s.owner ORDER BY s.owner`).all(...range),
    by_kind: db.prepare(`SELECT s.kind, ${sums} ${from} GROUP BY s.kind ORDER BY s.kind`).all(...range),
    estimated_tax_payments: db
      .prepare("SELECT jurisdiction, COUNT(*) AS payments, SUM(amount_cents) AS amount_cents FROM tax_payments WHERE tax_year = ? GROUP BY jurisdiction")
      .all(taxYear),
  };
}

// Words that begin, or appear inside, something other than a read. "replace" is only refused as
// a statement (REPLACE INTO): as a function it is ordinary string handling in a SELECT.
const NOT_A_READ = /\b(attach|detach|pragma\w*|insert|update|delete|replace\s+into|create|drop|alter|vacuum|reindex|analyze|explain)\b/i;
// Functions and tables that reach past the data: loading code, touching files, naming a
// tokenizer by address, reading the file's raw pages. Most are not in this build of SQLite
// (load_extension is switched off, readfile/writefile/edit do not exist); they are refused by
// name all the same, so that a different build changes nothing.
const NOT_FOR_QUERIES = /\b(load_extension|readfile|writefile|edit|fts3_tokenizer|sqlite_dbpage|zipfile|fsdir)\b\s*(\(|$|\s)/i;

/**
 * Refuses anything but one plain query. The handle being read-only already stops writes; this
 * stops the rest of what SQL can do with a database file: attaching another file to read it,
 * changing settings, loading code. Comments and quoted text are set aside first, so a word
 * inside a string is not mistaken for a command, and one hidden in a comment is not missed.
 */
export function assertSingleSelect(sql: string): void {
  // One pass, left to right, so that "--" inside a string is text and a quote inside a comment is not.
  const bare = sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) => (m.startsWith("--") || m.startsWith("/*") ? " " : "''"))
    .trim()
    .replace(/;\s*$/, "");
  if (/['"`]/.test(bare.replace(/''/g, ""))) throw new Error("That query has a quote that is never closed.");
  if (bare.includes(";")) throw new Error("Only one statement is allowed.");
  if (!/^(select|with)\b/i.test(bare)) throw new Error("Only a single SELECT (or WITH ... SELECT) is allowed.");
  const found = NOT_A_READ.exec(bare) ?? NOT_FOR_QUERIES.exec(bare);
  if (found) throw new Error(`Only a single SELECT is allowed: "${found[1]!.toUpperCase().replace(/\s+/g, " ")}" is not.`);
}

/**
 * Runs one SELECT and gives back its first rows. The query is checked and the handle should be one that cannot
 * write; what it may read is up to the handle, so a query from outside gets one from openCurated (mcp-schema.ts).
 */
export function rawQuery(db: Db, sql: string, maxRows = 500) {
  assertSingleSelect(sql);
  const rows: Record<string, unknown>[] = [];
  let truncated = false;
  for (const row of db.prepare(sql).iterate()) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(row as Record<string, unknown>);
  }
  return { rows, truncated };
}
