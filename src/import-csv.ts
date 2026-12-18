import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { type Db, inTransaction } from "./db.ts";
import { accountId } from "./ledger.ts";
import { parseDate, toCents } from "./money.ts";
import { merchantKey } from "./spending.ts";
import { accountLink } from "./sync.ts";

export interface CsvImportOptions {
  account: string;
  file: string;
  /** The file's text, when it was given on standard input rather than by path. */
  text?: string;
  /** Column header overrides; otherwise detected from common bank export names. */
  dateCol?: string;
  amountCol?: string;
  descriptionCol?: string;
  debitCol?: string;
  creditCol?: string;
  categoryCol?: string;
  /** Flip signs, for exports (many credit cards) that list purchases as positive. */
  invert?: boolean;
  /** 1-based line the header row is on, for files with a preamble. */
  headerLine?: number;
  dryRun?: boolean;
}

const GUESSES = {
  date: ["date", "posted date", "posting date", "post date", "transaction date", "trans. date"],
  amount: ["amount", "amount (usd)"],
  description: ["description", "original description", "transaction description", "payee", "name", "merchant", "merchant name", "details", "memo"],
  debit: ["debit", "withdrawal", "withdrawals", "amount debit"],
  credit: ["credit", "deposit", "deposits", "amount credit"],
  category: ["category"],
};

export function pickColumn(headers: string[], explicit: string | undefined, guesses: string[]): string | undefined {
  const byLower = new Map(headers.map((h) => [h.toLowerCase(), h]));
  if (explicit) {
    const found = byLower.get(explicit.toLowerCase());
    if (!found) throw new Error(`Column "${explicit}" not found. Columns in file: ${headers.join(", ")}`);
    return found;
  }
  for (const g of guesses) if (byLower.has(g)) return byLower.get(g);
  return undefined;
}

export interface CsvColumns { date?: string; description?: string; amount?: string; debit?: string; credit?: string; category?: string }

/** How one bank's export is read. Saved per account after an import from the UI, so the next file needs no setup. */
export interface CsvProfile { columns: CsvColumns; invert: boolean; headerLine: number }

export interface CsvTextOptions {
  columns?: CsvColumns;
  invert?: boolean;
  headerLine?: number;
  dryRun?: boolean;
  /** A named column that isn't in the file falls back to detection instead of stopping the import. */
  lenient?: boolean;
  /**
   * For an account linked to a bank feed that has sent no transactions for it yet: the last day
   * to take from files. The feed takes over the day after, and the import records that.
   */
  filesThrough?: string;
}

/** The day files stop and the feed takes over could not be set as asked. */
export class CutoverError extends Error {}

const NO_ROWS = { inserted: 0, fresh: 0, duplicates: 0, afterCutover: 0, cutoverOn: null as string | null, synced: false, cutoverOpen: false, filesThrough: null as string | null, fileLast: null as string | null, filesReach: null as string | null, invalid: [] as string[], first: null as string | null, last: null as string | null, moneyInCents: 0, moneyOutCents: 0 };

/**
 * Reads CSV text into an account's transactions. Does not open a transaction of its own; the
 * caller decides what else belongs in it. With `dryRun` nothing is written, and `fresh` says how
 * many rows a real run would add. When a needed column can't be found, `missing` names it and no
 * rows are read, so the caller can ask which column is which.
 *
 * An account linked to a bank feed takes its transactions from the feed from its cutover date
 * on, so rows dated then or later are left out and counted in `afterCutover`: the two sources
 * describe the same purchase differently, and taking both would count it twice.
 *
 * Until the feed has sent a first transaction for the account, where files stop is still open
 * (`cutoverOpen`): nothing from the feed is here to be doubled. `filesThrough` then says to take
 * files up to and including that day; a real run moves the account's cutover to the day after.
 * An account started from the feed has no cutover at all, so without this every row is left out.
 */
export function importCsvText(db: Db, accountName: string, text: string, opts: CsvTextOptions = {}) {
  const account = accountId(db, accountName);
  const headerLine = opts.headerLine ?? 1;
  const records = parse(text, {
    columns: true, bom: true, trim: true, skip_empty_lines: true, relax_column_count: true, from_line: headerLine,
  }) as Record<string, string>[];
  const headers = records.length ? Object.keys(records[0]!) : [];
  const want = opts.columns ?? {};
  const pick = (explicit: string | undefined, guesses: string[]) => {
    const known = !explicit || !opts.lenient || headers.some((h) => h.toLowerCase() === explicit.toLowerCase());
    return pickColumn(headers, known ? explicit : undefined, guesses);
  };
  const dateCol = pick(want.date, GUESSES.date);
  const descCol = pick(want.description, GUESSES.description);
  const amountCol = pick(want.amount, GUESSES.amount);
  // A single amount column wins; separate debit and credit columns are only read without one.
  const debitCol = amountCol ? undefined : pick(want.debit, GUESSES.debit);
  const creditCol = amountCol ? undefined : pick(want.credit, GUESSES.credit);
  const categoryCol = pick(want.category, GUESSES.category);
  const profile: CsvProfile = {
    columns: { date: dateCol, description: descCol, amount: amountCol, debit: debitCol, credit: creditCol, category: categoryCol },
    invert: opts.invert ?? false,
    headerLine,
  };
  const missing = records.length === 0 ? [] : [!dateCol && "date", !descCol && "description", !amountCol && !(debitCol || creditCol) && "amount (or debit/credit)"].filter(Boolean) as string[];
  if (records.length === 0 || missing.length) return { rows: records.length, headers, profile, missing, sample: [] as CsvSampleRow[], ...NO_ROWS };

  const insert = db.prepare(
    "INSERT OR IGNORE INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const exists = db.prepare("SELECT 1 FROM transactions WHERE dedupe_key = ?");
  const seen = new Map<string, number>();
  const invalid: string[] = [];
  const categoryRules = new Map((db.prepare("SELECT merchant, category FROM merchant_categories").all() as { merchant: string; category: string }[]).map((r) => [r.merchant, r.category]));
  const sample: CsvSampleRow[] = [];
  let inserted = 0, fresh = 0, valid = 0, moneyInCents = 0, moneyOutCents = 0;
  let first: string | null = null;
  let last: string | null = null;
  const link = accountLink(db, account);
  let afterCutover = 0;
  const fromFeed = link ? Number((db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND source_txn_id IS NOT NULL").get(account) as { n: number }).n) : 0;
  const cutoverOpen = link !== null && fromFeed === 0;
  // The last day a file row already here is dated: files cannot be said to stop before it.
  const filesReach = link ? (db.prepare("SELECT MAX(posted_on) AS day FROM transactions WHERE account_id = ? AND source_txn_id IS NULL").get(account) as { day: string | null }).day : null;
  let cutover = link?.cutover_on ?? null;
  if (opts.filesThrough !== undefined) {
    if (!link) throw new CutoverError("This account isn't linked to bank sync, so there is no day for files to stop.");
    if (!cutoverOpen) throw new CutoverError("Bank sync has already sent transactions for this account, so the day it takes over can no longer be moved from here.");
    if (filesReach && opts.filesThrough < filesReach) throw new CutoverError(`Files already imported into this account run to ${filesReach}. Choose that day or a later one.`);
    cutover = (db.prepare("SELECT date(?, '+1 day') AS day").get(opts.filesThrough) as { day: string }).day;
  }
  let fileLast: string | null = null;

  records.forEach((row, i) => {
    let postedOn: string, amount: number;
    try {
      postedOn = parseDate(row[dateCol!] ?? "");
      if (amountCol) {
        amount = toCents(row[amountCol] ?? "");
      } else {
        const debit = debitCol && row[debitCol] ? Math.abs(toCents(row[debitCol]!)) : 0;
        const credit = creditCol && row[creditCol] ? Math.abs(toCents(row[creditCol]!)) : 0;
        if (!debit && !credit) throw new Error("no debit or credit amount");
        amount = credit - debit;
      }
    } catch (err) {
      invalid.push(`row ${i + headerLine + 1}: ${(err as Error).message}`);
      return;
    }
    if (!fileLast || postedOn > fileLast) fileLast = postedOn;
    if (link && (!cutover || postedOn >= cutover)) {
      afterCutover++;
      return;
    }
    if (opts.invert) amount = -amount;
    const description = (row[descCol!] ?? "").replace(/\s+/g, " ").trim();
    // Identical rows in one file (two coffees, same day, same price) are numbered so both
    // import, while re-importing the file or an overlapping export stays a no-op.
    const base = `${account}|${postedOn}|${amount}|${description}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    const key = createHash("sha256").update(`${base}|${occurrence}`).digest("hex");
    // A category chosen for this merchant in the app wins over whatever the bank's file says.
    const category = categoryRules.get(merchantKey(description)) ?? (categoryCol ? row[categoryCol] || null : null);
    valid++;
    if (!first || postedOn < first) first = postedOn;
    if (!last || postedOn > last) last = postedOn;
    if (amount >= 0) moneyInCents += amount; else moneyOutCents -= amount;
    if (opts.dryRun) {
      const isNew = !exists.get(key);
      if (isNew) fresh++;
      if (sample.length < SAMPLE_ROWS) sample.push({ posted_on: postedOn, description, amount_cents: amount, category, is_new: isNew });
      return;
    }
    inserted += Number(insert.run(account, postedOn, amount, description, category, key).changes);
  });

  if (opts.filesThrough !== undefined && !opts.dryRun) db.prepare("UPDATE account_links SET cutover_on = ? WHERE account_id = ?").run(cutover, account);

  return {
    rows: records.length, headers, profile, missing, sample,
    inserted,
    fresh: opts.dryRun ? fresh : inserted,
    duplicates: valid - (opts.dryRun ? fresh : inserted),
    afterCutover, cutoverOn: cutover, synced: link !== null, cutoverOpen, filesThrough: opts.filesThrough ?? null, fileLast, filesReach,
    invalid, first, last, moneyInCents, moneyOutCents,
  };
}

const SAMPLE_ROWS = 6;
export interface CsvSampleRow { posted_on: string; description: string; amount_cents: number; category: string | null; is_new: boolean }

/** Imports a CSV file by path, for the command line. Stops with instructions when a column can't be found. */
export function importCsv(db: Db, opts: CsvImportOptions) {
  const result = inTransaction(db, () =>
    importCsvText(db, opts.account, opts.text ?? readFileSync(opts.file, "utf8"), {
      columns: { date: opts.dateCol, description: opts.descriptionCol, amount: opts.amountCol, debit: opts.debitCol, credit: opts.creditCol, category: opts.categoryCol },
      invert: opts.invert, headerLine: opts.headerLine, dryRun: opts.dryRun,
    }),
  );
  if (result.missing.length) {
    throw new Error(`Could not find a ${result.missing.join(", ")} column. Columns in file: ${result.headers.join(", ")}. Name them with --date-col, --description-col, --amount-col.`);
  }
  // A dry run has always reported no duplicates, because it never looked; the command line keeps that.
  return { rows: result.rows, inserted: result.inserted, duplicates: opts.dryRun ? 0 : result.duplicates, invalid: result.invalid, first: result.first, last: result.last, afterCutover: result.afterCutover, cutoverOn: result.cutoverOn };
}

/** The saved way of reading this account's exports, if one has been imported from the UI before. */
export const csvProfile = (db: Db, account: number) => importProfile<CsvProfile>(db, account, "transactions");
export const saveCsvProfile = (db: Db, account: number, profile: CsvProfile) => saveImportProfile(db, account, "transactions", profile);

export function importProfile<T>(db: Db, account: number, kind: "transactions" | "positions"): T | null {
  const row = db.prepare("SELECT options FROM import_profiles WHERE account_id = ? AND kind = ?").get(account, kind) as { options: string } | undefined;
  return row ? (JSON.parse(row.options) as T) : null;
}

export function saveImportProfile(db: Db, account: number, kind: "transactions" | "positions", profile: unknown): void {
  db.prepare(
    `INSERT INTO import_profiles (account_id, kind, options) VALUES (?, ?, ?)
     ON CONFLICT (account_id, kind) DO UPDATE SET options = excluded.options, updated_at = datetime('now')`,
  ).run(account, kind, JSON.stringify(profile));
}
