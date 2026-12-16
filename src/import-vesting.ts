// Reads a stock plan's vesting schedule (shares promised on future dates) from an Excel or CSV
// export. Unvested shares are tracked apart from holdings and are never part of net worth.
import { parse } from "csv-parse/sync";
import { pickColumn } from "./import-csv.ts";
import { parseDate } from "./money.ts";
import { excelDate, looksLikeXlsx, readXlsx } from "./xlsx.ts";

export interface VestingColumns { date?: string; shares?: string; symbol?: string; recordType?: string }
/** How the file is read. `symbol` names the stock when the file doesn't. */
export interface VestingOptions { columns?: VestingColumns; sheet?: string; headerLine?: number; symbol?: string }
export interface Vest { symbol: string; vest_on: string; shares: number }

// E*TRADE's stock plan export lists each vest as a "Vest Schedule" line with a "Vest Date" and a
// "Vested Qty." (the amount vesting that day), under a "Grant" line that carries the symbol.
const GUESSES = {
  date: ["vest date", "vesting date", "vest on", "vests on", "date"],
  shares: ["shares", "quantity", "qty", "vest qty", "vest qty.", "vesting qty", "shares vesting", "vested qty.", "vested qty", "unvested qty.", "unvested qty", "unvested shares"],
  symbol: ["symbol", "ticker", "stock"],
  recordType: ["record type"],
};
const MAX_HEADER_LINE = 25;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A date as exports write them: 2027-03-15, 3/15/2027, 15-MAR-2027, Mar 15, 2027, or Excel's day count. */
export function looseDate(value: string): string | null {
  const s = value.trim();
  const named = /^(\d{1,2})[-\s]([a-z]{3})[a-z]*[-\s,]+(\d{4})$/i.exec(s) ?? /^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(s);
  try {
    if (named) {
      const [day, month] = /^\d/.test(named[1]!) ? [named[1]!, named[2]!] : [named[2]!, named[1]!];
      const m = MONTHS.indexOf(month.toLowerCase());
      return m < 0 ? null : parseDate(`${named[3]}-${m + 1}-${day}`);
    }
    return excelDate(s) ?? parseDate(s);
  } catch {
    return null;
  }
}

const number = (value: string) => {
  const n = Number(value.replace(/[,\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

/** The sheets of the file as rows of text. A CSV is one sheet. */
function sheetsOf(file: Buffer): { name: string; rows: string[][] }[] {
  if (looksLikeXlsx(file)) return readXlsx(file);
  if (file.includes(0)) throw new Error("it is neither an .xlsx workbook nor a CSV. If it is an older .xls file, open it and save it as .xlsx or CSV");
  let rows: string[][];
  try {
    rows = parse(file.toString("utf8"), { bom: true, trim: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true }) as string[][];
  } catch {
    // The parser's own message quotes the file, and this one is shown as it is.
    throw new Error("it is not a CSV that can be followed");
  }
  return [{ name: "", rows }];
}

/**
 * The vests in the file that are still to come, one per stock and day. Lines that have already
 * vested are counted and left out. A line with no symbol of its own takes the last one named
 * above it, which is how a schedule nested under its grant reads.
 */
export function readVesting(file: Buffer, opts: VestingOptions = {}, today: string) {
  const sheets = sheetsOf(file).filter((s) => s.rows.length > 0);
  const want = opts.columns ?? {};

  const tryAt = (sheet: { name: string; rows: string[][] }, headerLine: number) => {
    const headers = (sheet.rows[headerLine - 1] ?? []).filter(Boolean);
    const pick = (explicit: string | undefined, guesses: string[]) =>
      pickColumn(headers, explicit && headers.some((h) => h.toLowerCase() === explicit.toLowerCase()) ? explicit : undefined, guesses);
    const columns: VestingColumns = { date: pick(want.date, GUESSES.date), shares: pick(want.shares, GUESSES.shares), symbol: pick(want.symbol, GUESSES.symbol), recordType: pick(want.recordType, GUESSES.recordType) };
    return { sheet, headerLine, headers, columns, missing: [!columns.date && "vest date", !columns.shares && "number of shares"].filter(Boolean) as string[] };
  };

  // Without being told where to look: the first sheet, and the first line in it, that names both columns.
  const candidates = opts.sheet !== undefined && sheets.some((s) => s.name === opts.sheet) ? sheets.filter((s) => s.name === opts.sheet) : sheets;
  let found: ReturnType<typeof tryAt> | undefined;
  if (opts.headerLine) found = candidates[0] && tryAt(candidates[0], opts.headerLine);
  else {
    outer: for (const sheet of candidates) {
      for (let line = 1; line <= Math.min(MAX_HEADER_LINE, sheet.rows.length); line++) {
        const attempt = tryAt(sheet, line);
        if (attempt.missing.length === 0) { found = attempt; break outer; }
      }
    }
    found ??= candidates[0] && tryAt(candidates[0], 1);
  }
  if (!found) throw new Error("it has no rows");

  const { sheet, headerLine, headers, columns, missing } = found;
  const index = (name: string | undefined) => (name ? (sheet.rows[headerLine - 1] ?? []).indexOf(name) : -1);
  const [dateAt, sharesAt, symbolAt, typeAt] = [index(columns.date), index(columns.shares), index(columns.symbol), index(columns.recordType)];
  const body = sheet.rows.slice(headerLine);
  // Where lines say what they are, only the schedule lines are vests; a grant line's dates and totals are something else.
  const scheduleOnly = typeAt >= 0 && body.some((r) => /vest(ing)? schedule/i.test(r[typeAt] ?? ""));

  const merged = new Map<string, Vest>();
  let already = 0, unnamed = 0, lastSymbol = "";
  if (missing.length === 0) {
    for (const row of body) {
      const named = symbolAt >= 0 ? (row[symbolAt] ?? "").toUpperCase().replace(/\*+$/, "") : "";
      if (named && named.length <= 12) lastSymbol = named;
      if (scheduleOnly && !/vest(ing)? schedule/i.test(row[typeAt] ?? "")) continue;
      const vest_on = looseDate(row[dateAt] ?? "");
      const shares = number(row[sharesAt] ?? "");
      if (!vest_on || !(shares > 0)) continue;
      if (vest_on <= today) { already++; continue; }
      const symbol = lastSymbol || (opts.symbol ?? "").trim().toUpperCase();
      if (!symbol) unnamed++;
      const key = `${symbol} ${vest_on}`;
      merged.set(key, { symbol, vest_on, shares: (merged.get(key)?.shares ?? 0) + shares });
    }
  }
  return {
    sheets: sheets.map((s) => s.name).filter(Boolean),
    sheet: sheet.name,
    headers,
    options: { columns, sheet: sheet.name, headerLine, symbol: opts.symbol?.trim().toUpperCase() || undefined },
    missing,
    needsSymbol: unnamed > 0,
    alreadyVested: already,
    vests: [...merged.values()].sort((a, b) => a.vest_on.localeCompare(b.vest_on) || a.symbol.localeCompare(b.symbol)),
  };
}
