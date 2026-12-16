// Reads a broker's positions export (what you hold right now) into an account's holdings.
// Unlike transactions, a positions file is a snapshot: it replaces what the account held before,
// so anything held last time and missing from the file is recorded as sold.
import { parse } from "csv-parse/sync";
import type { Db } from "./db.ts";
import { importProfile, pickColumn, saveImportProfile } from "./import-csv.ts";
import { setBalance, setHolding } from "./ledger.ts";
import { toCents } from "./money.ts";

export interface PositionColumns { symbol?: string; description?: string; quantity?: string; value?: string; costBasis?: string; account?: string }

/** How one broker's export is read, remembered per account. `accountValue` picks this account's rows out of a file covering several. */
export interface PositionsProfile { columns: PositionColumns; headerLine: number; accountValue?: string }

export interface Position { symbol: string; description: string | null; quantity: number | null; value_cents: number; cost_basis_cents: number | null }

const GUESSES = {
  symbol: ["symbol", "ticker", "ticker symbol", "security", "investment", "fund"],
  description: ["description", "security description", "investment name", "security name", "fund name", "name"],
  quantity: ["quantity", "shares", "qty", "units", "shares/units", "shares owned"],
  value: ["current value", "value $", "market value", "value", "total value", "ending value", "current balance", "balance"],
  costBasis: ["cost basis total", "cost basis", "total cost", "total cost basis"],
  account: ["account name", "account"],
};
const NOT_A_POSITION = /^(totals?|sub-?total|account total|grand total|pending activity)$/i;
const MAX_HEADER_LINE = 25;

/**
 * Account numbers are never kept. A column of them can still pick out this account's rows: the
 * choice is shown, matched, and saved by its last four characters only.
 */
const accountLabel = (column: string, value: string) => (/number|#|\bno\b/i.test(column) && value.length > 4 ? `…${value.slice(-4)}` : value);

function parseAt(text: string, headerLine: number): Record<string, string>[] {
  return parse(text, { columns: true, bom: true, trim: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true, from_line: headerLine }) as Record<string, string>[];
}

/**
 * The positions in the file for one account. Brokers wrap the table in summary and disclaimer
 * lines, so without a header line to go on, the first line naming both a symbol and a value
 * column is used, and rows that aren't positions (totals, footnotes) are counted and left out.
 */
export function readPositions(text: string, opts: Partial<PositionsProfile> = {}) {
  const want = opts.columns ?? {};
  const read = (headerLine: number) => {
    const records = parseAt(text, headerLine);
    const headers = records.length ? Object.keys(records[0]!) : [];
    const pick = (explicit: string | undefined, guesses: string[]) =>
      pickColumn(headers, explicit && headers.some((h) => h.toLowerCase() === explicit.toLowerCase()) ? explicit : undefined, guesses);
    const columns: PositionColumns = {
      symbol: pick(want.symbol, GUESSES.symbol), description: pick(want.description, GUESSES.description),
      quantity: pick(want.quantity, GUESSES.quantity), value: pick(want.value, GUESSES.value),
      costBasis: pick(want.costBasis, GUESSES.costBasis), account: pick(want.account, GUESSES.account),
    };
    const missing = [!(columns.symbol || columns.description) && "symbol", !columns.value && "value"].filter(Boolean) as string[];
    return { records, headers, columns, missing };
  };

  let headerLine = opts.headerLine ?? 1;
  let found: ReturnType<typeof read> | undefined;
  if (opts.headerLine !== undefined) {
    found = read(headerLine);
  } else {
    for (let line = 1; line <= MAX_HEADER_LINE; line++) {
      let here: ReturnType<typeof read>;
      try {
        here = read(line);
      } catch {
        continue; // a line of preamble that doesn't parse as a header; keep looking below it
      }
      if (here.records.length === 0) break;
      found ??= here; // if no line fits, report against the first one
      if (here.missing.length === 0) {
        [found, headerLine] = [here, line];
        break;
      }
    }
    found ??= { records: [], headers: [], columns: {}, missing: ["symbol", "value"] };
  }
  const { records, headers, columns, missing } = found;
  const profile: PositionsProfile = { columns, headerLine, accountValue: opts.accountValue };
  if (missing.length) return { headers, profile, missing, accountValues: [] as string[], needsAccount: false, positions: [] as Position[], ignored: 0 };

  const bySymbol = new Map<string, Position>();
  const accountValues = new Set<string>();
  let ignored = 0;
  for (const row of records) {
    const raw = ((columns.symbol && row[columns.symbol]) || "").replace(/\*+$/, "").trim();
    const description = ((columns.description && row[columns.description]) || "").replace(/\s+/g, " ").trim() || null;
    // A workplace fund often has no ticker; its name stands in.
    const symbol = (raw || description || "").toUpperCase().slice(0, 60);
    let value: number;
    try {
      value = toCents(row[columns.value!] ?? "");
    } catch {
      if (symbol) ignored++;
      continue;
    }
    if (!symbol || NOT_A_POSITION.test(symbol)) { ignored++; continue; }
    if (columns.account) {
      const label = accountLabel(columns.account, row[columns.account] ?? "");
      if (label) accountValues.add(label);
      if (opts.accountValue !== undefined && label !== opts.accountValue) continue;
    }
    const number = (text: string | undefined) => { const n = Number((text ?? "").replace(/[$,\s]/g, "")); return text && Number.isFinite(n) ? n : null; };
    const cents = (text: string | undefined) => { try { return toCents(text ?? ""); } catch { return null; } };
    const quantity = number(columns.quantity && row[columns.quantity]);
    const costBasis = cents(columns.costBasis && row[columns.costBasis]);
    // The same holding on two lines (separate lots, or cash and margin) is one position.
    const held = bySymbol.get(symbol);
    if (held) {
      held.value_cents += value;
      held.quantity = held.quantity === null && quantity === null ? null : (held.quantity ?? 0) + (quantity ?? 0);
      held.cost_basis_cents = held.cost_basis_cents === null && costBasis === null ? null : (held.cost_basis_cents ?? 0) + (costBasis ?? 0);
    } else {
      bySymbol.set(symbol, { symbol, description: raw ? description : null, quantity, value_cents: value, cost_basis_cents: costBasis });
    }
  }
  // A file covering several accounts can't be imported into one until you say which rows are its own.
  const needsAccount = accountValues.size > 1 && (opts.accountValue === undefined || !accountValues.has(opts.accountValue));
  return {
    headers, profile, missing, accountValues: [...accountValues].sort(), needsAccount, ignored,
    positions: needsAccount ? [] : [...bySymbol.values()].sort((a, b) => b.value_cents - a.value_cents),
  };
}

interface Held { symbol: string; value_cents: number; asset_class: string | null }

/** What the account holds now, going by the latest row for each symbol. */
function currentHoldings(db: Db, account: number): Held[] {
  return db.prepare(
    `SELECT h.symbol, h.value_cents, h.asset_class FROM holdings h
     WHERE h.account_id = ? AND h.value_cents > 0
       AND h.as_of = (SELECT MAX(as_of) FROM holdings WHERE account_id = h.account_id AND symbol = h.symbol)`,
  ).all(account) as unknown as Held[];
}

/** A file doesn't say what kind of thing a holding is, so the last answer given for that symbol, in any account, is reused. */
export function knownClass(db: Db, symbol: string, description: string | null): string | null {
  const row = db.prepare("SELECT asset_class FROM holdings WHERE symbol = ? AND asset_class IS NOT NULL ORDER BY as_of DESC LIMIT 1").get(symbol) as { asset_class: string } | undefined;
  if (row) return row.asset_class;
  return /^cash$/i.test(symbol) || /money market|cash reserves|sweep/i.test(`${symbol} ${description ?? ""}`) ? "cash" : null;
}

/** The file's positions set against what the account held before: each one's kind and previous value, and what has gone. */
export function planPositions(db: Db, account: number, positions: Position[], classes: Record<string, string> = {}) {
  const before = new Map(currentHoldings(db, account).map((h) => [h.symbol, h]));
  const inFile = new Set(positions.map((p) => p.symbol));
  return {
    positions: positions.map((p) => ({
      ...p,
      asset_class: classes[p.symbol] ?? knownClass(db, p.symbol, p.description),
      previous_value_cents: before.get(p.symbol)?.value_cents ?? null,
    })),
    sold: [...before.values()].filter((h) => !inFile.has(h.symbol)).map((h) => ({ symbol: h.symbol, asset_class: h.asset_class, previous_value_cents: h.value_cents })),
    total_cents: positions.reduce((n, p) => n + p.value_cents, 0),
  };
}

/** Records the snapshot: every position in the file, a zero for each one that has gone, and optionally the balance they add up to. */
export function applyPositions(db: Db, accountName: string, plan: ReturnType<typeof planPositions>, asOf: string, alsoSetBalance: boolean): void {
  for (const p of plan.positions) {
    setHolding(db, { account: accountName, symbol: p.symbol, valueCents: p.value_cents, asOf, quantity: p.quantity ?? undefined, costBasisCents: p.cost_basis_cents ?? undefined, assetClass: p.asset_class ?? undefined });
  }
  for (const s of plan.sold) setHolding(db, { account: accountName, symbol: s.symbol, valueCents: 0, asOf, quantity: 0, assetClass: s.asset_class ?? undefined });
  if (alsoSetBalance) setBalance(db, { account: accountName, balanceCents: plan.total_cents, asOf, source: "positions" });
}

export const positionsProfile = (db: Db, account: number) => importProfile<PositionsProfile>(db, account, "positions");
export const savePositionsProfile = (db: Db, account: number, profile: PositionsProfile) => saveImportProfile(db, account, "positions", profile);
