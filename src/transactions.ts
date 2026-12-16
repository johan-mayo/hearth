// One month's transactions, a page at a time, for looking at in the app: was this charged twice,
// what did that import bring in. Reading only: nothing here writes, and the server asks it on the
// handle that cannot. Every value from a request reaches SQL as a bound parameter, never as text.
// What comes back is what a bank statement line shows, with the account's name: no account
// number (none is stored), no notes, no tax tag, nothing about where a row was imported from.
import type { Db } from "./db.ts";
import { people } from "./queries.ts";
import { RequestError } from "./setup.ts";
import { addMonths } from "./spending.ts";

/** A page is never larger than this, whatever is asked for. */
export const MAX_PAGE = 200;
export const DEFAULT_PAGE = 100;
/** The longest search text taken. Longer is refused, not cut short and answered as if it were what was asked. */
export const MAX_SEARCH = 100;

export interface TransactionRow { id: number; posted_on: string; description: string; amount_cents: number; category: string | null; account: string }
export interface TransactionPage {
  rows: TransactionRow[];
  /** How many rows match in all, of which `rows` is one page. */
  total: number;
  /** The categories in use that month (for that person), whatever else is being filtered on: what there is to choose from. */
  categories: string[];
}
export interface TransactionFilter {
  month: string;
  /** Text to find anywhere in the description, taken literally. */
  q?: string;
  /** An account's id. */
  account?: number;
  /** A category, exactly, in any case. "Uncategorised" is whatever has none, as it is in the month's spending. */
  category?: string;
  /** One person: only what is in accounts in that person's name. */
  owner?: string;
  limit?: number;
  offset?: number;
}

/** `%`, `_` and the escape character itself stand for themselves, so a search for "50%" finds "50%" and not everything with "50" in it. */
const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/**
 * The transactions posted in one month, newest first, narrowed by whichever of the filters are
 * given, and one page of them. The month is always applied: no combination of the others reaches
 * outside it.
 */
export function transactionPage(db: Db, filter: TransactionFilter): TransactionPage {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(filter.month)) throw new Error("A month is YYYY-MM");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? DEFAULT_PAGE), 1), MAX_PAGE);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const from = `${filter.month}-01`;
  const before = `${addMonths(filter.month, 1)}-01`;
  const owner = filter.owner ?? null;
  const scope = "t.posted_on >= ? AND t.posted_on < ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)";
  const scoped = [from, before, owner, owner];
  const where = `${scope}
       AND (? IS NULL OR t.account_id = ?)
       AND (? IS NULL OR COALESCE(t.category, 'Uncategorised') = ? COLLATE NOCASE)
       AND (? IS NULL OR t.description LIKE ? ESCAPE '\\')`;
  const account = filter.account ?? null;
  const category = filter.category || null;
  const q = filter.q?.trim() || null;
  const like = q === null ? null : `%${literal(q)}%`;
  const args = [...scoped, account, account, category, category, like, like];
  const rows = db
    .prepare(
      `SELECT t.id, t.posted_on, t.description, t.amount_cents, t.category, a.name AS account
       FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE ${where}
       ORDER BY t.posted_on DESC, t.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset) as unknown as TransactionRow[];
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE ${where}`).get(...args) as { total: number };
  const categories = (db
    .prepare(`SELECT DISTINCT t.category AS category FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE ${scope} AND t.category IS NOT NULL ORDER BY t.category COLLATE NOCASE`)
    .all(...scoped) as { category: string }[]).map((r) => r.category);
  return { rows, total: Number(total), categories };
}

/** A whole number from the address, or nothing when it was not given. Anything else is refused. */
function wholeNumber(value: string | null, name: string, least: number): number | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d{1,9}$/.test(value) || Number(value) < least) throw new RequestError(400, `${name} must be a whole number, ${least} or more.`);
  return Number(value);
}

/**
 * GET /api/transactions: the page asked for in the address, checked before anything is read.
 * `month` (YYYY-MM, this month when left out), `q`, `account` (an id), `category`, `owner` (a
 * person in the household, as for /api/month), `limit` (capped at MAX_PAGE) and `offset`.
 */
export function transactionsRequest(db: Db, query: URLSearchParams, thisMonth: string): TransactionPage {
  const month = query.get("month") ?? thisMonth;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new RequestError(400, "The month must be given as YYYY-MM.");
  const q = query.get("q") ?? "";
  if (q.length > MAX_SEARCH) throw new RequestError(400, `Search for ${MAX_SEARCH} characters or fewer.`);
  const category = query.get("category") ?? "";
  if (category.length > MAX_SEARCH) throw new RequestError(400, "That is not a category.");
  const asked = query.get("owner");
  const owner = asked === null ? undefined : people(db).find((p) => p.name.toLowerCase() === asked.toLowerCase())?.name;
  // Said without repeating the name: what was asked for is never written back into an answer.
  if (asked !== null && owner === undefined) throw new RequestError(404, "No one by that name is in the household.");
  return transactionPage(db, {
    month, q, category, owner,
    account: wholeNumber(query.get("account"), "The account", 1),
    limit: wholeNumber(query.get("limit"), "The page size", 1),
    offset: wholeNumber(query.get("offset"), "The offset", 0),
  });
}
