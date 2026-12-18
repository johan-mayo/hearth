// The bank-sync batch contract, version 1: one JSON file of feed data, checked in full before
// any of it is used. A batch that is wrong anywhere is refused whole, so nothing is ever half
// applied. Anything not named here (a mask, an account number, a field from a later version)
// is a reason to refuse, not something to ignore.
import { z } from "zod";
import { parseDate } from "./money.ts";

export const BATCH_FORMAT = "hearth-bank-batch";
export const BATCH_VERSION = 1;
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;

const MONEY = /^-?\d{1,12}(\.\d{1,4})?$/;
const QUANTITY = /^-?\d{1,14}(\.\d{1,10})?$/;
// A unit price is quoted far more finely than money is counted, and is not kept: value is.
const PRICE = /^\d{1,12}(\.\d{1,10})?$/;

/**
 * A decimal string of dollars as whole cents. Feeds send four decimal places; the half-way
 * case rounds to the even cent, so a long run of them does not drift one way.
 */
export function decimalToCents(text: string): number {
  if (!MONEY.test(text)) throw new Error(`Invalid amount: "${text}"`);
  const negative = text.startsWith("-");
  const [whole, frac = ""] = text.replace("-", "").split(".") as [string, string?];
  const digits = (frac + "0000").slice(0, 4);
  let cents = Number(whole) * 100 + Number(digits.slice(0, 2));
  const rest = Number(digits.slice(2));
  if (rest > 50 || (rest === 50 && cents % 2 === 1)) cents += 1;
  return negative && cents !== 0 ? -cents : cents;
}

/**
 * An account's name with anything that could be part of its number taken out: banks like to
 * put the last four digits in the name ("Checking ...1234").
 */
export function scrubName(name: string | null | undefined): string | null {
  if (!name) return null;
  const clean = name.replace(/(?:(?<![A-Za-z])[x#*•·.\-]+\s*)?\d{4,}/gi, " ").replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").trim().replace(/[\s\-–:,]+$/, "");
  return clean || null;
}

const isDay = (v: string) => { try { return parseDate(v) === v; } catch { return false; } };
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").refine(isDay, "not a real date");
const money = z.string().regex(MONEY, "a decimal string with at most 4 decimal places");
const quantity = z.string().regex(QUANTITY, "a decimal string with at most 10 decimal places");
const usd = z.literal("USD", "only USD is supported");
const opaque = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "an opaque id of letters, digits and _ . : -");
// An id made only of digits is what an account number looks like, and those never come in.
const accountRef = opaque.refine((v) => !/^\d+$/.test(v), "an opaque id, not a number");
const label = (max: number) => z.string().max(max).nullish();

const schema = z.strictObject({
  format: z.literal(BATCH_FORMAT),
  version: z.literal(BATCH_VERSION),
  batch_id: opaque,
  source: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "a short lower-case name"),
  created_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/, "an ISO-8601 time in UTC, ending in Z").refine((v) => !Number.isNaN(Date.parse(v)), "not a real time"),
  accounts: z.array(z.strictObject({
    source_account_id: accountRef,
    institution: label(120),
    name: label(120),
    official_name: label(160),
    class: z.enum(["cash", "liability", "investment"]),
    type: label(60),
    subtype: label(60),
    currency: usd,
  })).max(200),
  balances: z.array(z.strictObject({
    source_account_id: accountRef,
    as_of: day,
    current: money,
    available: money.nullish(),
    currency: usd,
  })).max(5000).default([]),
  transactions: z.array(z.strictObject({
    source_txn_id: opaque,
    source_account_id: accountRef,
    date: day,
    amount: money,
    currency: usd,
    description: z.string().max(500).refine((v) => v.trim().length > 0, "empty"),
    merchant_name: label(200),
    category: label(100),
    category_detail: label(100),
    pending: z.literal(false, "pending rows are not accepted; send posted rows only").optional(),
  })).max(50_000).default([]),
  coverage: z.array(z.strictObject({
    source_account_id: accountRef,
    kind: z.enum(["transactions", "holdings"]),
    date_from: day,
    date_to: day,
    complete: z.boolean(),
  })).max(1000).default([]),
  holdings: z.array(z.strictObject({
    source_account_id: accountRef,
    source_security_id: opaque,
    as_of: day,
    // Feeds use more than exchange tickers here: a plan's own fund codes, and "CUR:USD" for cash.
    symbol: z.string().regex(/^[A-Za-z0-9.\-^=/: ]{1,32}$/, "a ticker symbol").nullish(),
    security_name: z.string().min(1).max(200),
    security_type: label(60),
    quantity: quantity,
    price: z.string().regex(PRICE, "a decimal string with at most 10 decimal places").nullish(),
    value: money,
    cost_basis: money.nullish(),
    currency: usd,
  })).max(20_000).default([]),
});

export interface FeedAccount { sourceAccountId: string; institution: string | null; name: string | null; class: "cash" | "liability" | "investment"; type: string | null; subtype: string | null }
export interface FeedBalance { sourceAccountId: string; asOf: string; currentCents: number }
export interface FeedTransaction { sourceTxnId: string; sourceAccountId: string; date: string; amountCents: number; description: string; merchantName: string | null; category: string | null; categoryDetail: string | null }
export interface FeedCoverage { sourceAccountId: string; kind: "transactions" | "holdings"; from: string; to: string; complete: boolean }
export interface FeedHolding { sourceAccountId: string; sourceSecurityId: string; asOf: string; symbol: string | null; name: string; type: string | null; quantity: number; valueCents: number; costBasisCents: number | null }

/** A batch that passed every check, in Hearth's own terms: cents, scrubbed names, tidy text. */
export interface Batch {
  batchId: string;
  source: string;
  createdAt: string;
  accounts: FeedAccount[];
  balances: FeedBalance[];
  transactions: FeedTransaction[];
  coverage: FeedCoverage[];
  holdings: FeedHolding[];
}

export type BatchResult = { ok: true; batch: Batch } | { ok: false; errors: string[] };

const MAX_ERRORS = 25;
/** Anything from the file that is repeated back in an error, cut short: the file is not trusted, and errors are logged. */
const clip = (value: unknown, max = 40) => { const text = typeof value === "string" ? value : JSON.stringify(value ?? null) ?? "null"; return text.length > max ? `${text.slice(0, max)}…` : text; };
const tidy = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim() || null;
const DAY_MS = 86_400_000;

/** Reads and checks a batch file's text. Either all of it is usable, or none of it is. */
export function readBatch(text: string): BatchResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["The file is not valid JSON."] };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, errors: ["The file is not a batch: it should be one JSON object."] };
  const head = raw as Record<string, unknown>;
  // Said first and plainly, because a newer writer is the likeliest reason for everything else to fail.
  // Neither repeats what the file says unless it is a version number: whatever wrote it may have put anything there, a token included.
  if (head.format !== BATCH_FORMAT) return { ok: false, errors: [`Not a ${BATCH_FORMAT} file: its format says something else.`] };
  const version = typeof head.version === "number" && Number.isInteger(head.version) && head.version >= 0 && head.version < 1000 ? `version ${head.version}` : "That version";
  if (head.version !== BATCH_VERSION) return { ok: false, errors: [`Batch ${version} is not supported; this Hearth reads version ${BATCH_VERSION}.`] };

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const all = parsed.error.issues.map((i) => {
      const path = i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "");
      const extra = i.code === "unrecognized_keys" ? `unknown field${i.keys.length > 1 ? "s" : ""} ${i.keys.slice(0, 5).map((k) => `"${clip(k)}"`).join(", ")}` : i.message;
      return `${clip(path, 80) || "batch"}: ${clip(extra, 200)}`;
    });
    return { ok: false, errors: capped(all) };
  }
  const b = parsed.data;
  const errors: string[] = [];
  const latest = new Date(Date.parse(b.created_at) + 2 * DAY_MS).toISOString().slice(0, 10);

  const known = new Set<string>();
  b.accounts.forEach((a, i) => {
    if (known.has(a.source_account_id)) errors.push(`accounts[${i}]: "${a.source_account_id}" is listed twice`);
    known.add(a.source_account_id);
  });
  const refers = (list: { source_account_id: string }[], what: string) => list.forEach((r, i) => {
    if (!known.has(r.source_account_id)) errors.push(`${what}[${i}]: account "${r.source_account_id}" is not in accounts`);
  });
  refers(b.balances, "balances");
  refers(b.transactions, "transactions");
  refers(b.coverage, "coverage");
  refers(b.holdings, "holdings");

  const txnIds = new Set<string>();
  b.transactions.forEach((t, i) => {
    if (txnIds.has(t.source_txn_id)) errors.push(`transactions[${i}]: "${t.source_txn_id}" appears twice`);
    txnIds.add(t.source_txn_id);
    if (t.date > latest) errors.push(`transactions[${i}]: dated ${t.date}, after the batch was made`);
  });
  const balanceDays = new Set<string>();
  b.balances.forEach((r, i) => {
    const key = `${r.source_account_id}|${r.as_of}`;
    if (balanceDays.has(key)) errors.push(`balances[${i}]: a second balance for the same account and day`);
    balanceDays.add(key);
    if (r.as_of > latest) errors.push(`balances[${i}]: dated ${r.as_of}, after the batch was made`);
  });
  b.holdings.forEach((h, i) => { if (h.as_of > latest) errors.push(`holdings[${i}]: dated ${h.as_of}, after the batch was made`); });
  b.coverage.forEach((c, i) => { if (c.date_from > c.date_to) errors.push(`coverage[${i}]: date_from is after date_to`); });
  if (errors.length) return { ok: false, errors: capped(errors) };

  return {
    ok: true,
    batch: {
      batchId: b.batch_id,
      source: b.source,
      // One spelling for every time, so that two batches can be put in order by comparing text.
      createdAt: new Date(Date.parse(b.created_at)).toISOString(),
      accounts: b.accounts.map((a) => ({
        sourceAccountId: a.source_account_id, institution: scrubName(a.institution), name: scrubName(a.name) ?? scrubName(a.official_name),
        class: a.class, type: tidy(a.type), subtype: tidy(a.subtype),
      })),
      balances: b.balances.map((r) => ({ sourceAccountId: r.source_account_id, asOf: r.as_of, currentCents: decimalToCents(r.current) })),
      transactions: b.transactions.map((t) => ({
        sourceTxnId: t.source_txn_id, sourceAccountId: t.source_account_id, date: t.date, amountCents: decimalToCents(t.amount),
        description: tidy(t.description)!, merchantName: tidy(t.merchant_name), category: tidy(t.category), categoryDetail: tidy(t.category_detail),
      })),
      coverage: b.coverage.map((c) => ({ sourceAccountId: c.source_account_id, kind: c.kind, from: c.date_from, to: c.date_to, complete: c.complete })),
      holdings: b.holdings.map((h) => ({
        sourceAccountId: h.source_account_id, sourceSecurityId: h.source_security_id, asOf: h.as_of, symbol: tidy(h.symbol)?.toUpperCase() ?? null,
        name: tidy(h.security_name)!, type: tidy(h.security_type), quantity: Number(h.quantity), valueCents: decimalToCents(h.value),
        costBasisCents: h.cost_basis == null ? null : decimalToCents(h.cost_basis),
      })),
    },
  };
}

function capped(errors: string[]): string[] {
  return errors.length > MAX_ERRORS ? [...errors.slice(0, MAX_ERRORS), `…and ${errors.length - MAX_ERRORS} more.`] : errors;
}
