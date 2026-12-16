// Income the bank shows arriving, set beside the income entered by hand.
//
// Entered income (income_sources, income_events) is gross pay with what was withheld from it.
// Bank income is every deposit that counts as income (see moneyIn in spending.ts): take-home
// amounts, known only as they arrive. A payer and a source can be the same employer, so they are
// tied together, by name unless payer_sources says otherwise, and the pay is counted once.
// A deposit with a pay stub (an event naming that deposit) is counted as the stub's gross. For
// pay entered without naming a deposit, the whole month stands: in a month where such cash pay
// exists for a source, that source's deposits are left out. Every other deposit fills in.
//
// A source is a revenue stream: one employer, client or business, with a kind (W-2, 1099,
// business, other) that says how it is taxed. A payer tied to a stream takes the stream's kind.
// One that is not yet tied to anything gets a guess from its bank description, marked as a guess.

import type { Db } from "./db.ts";
import { depositsByPayer, merchantKey, type IncomeKind } from "./spending.ts";

interface Source { id: number; name: string; kind: string; owner: string }

const PAYROLL = /\b(payroll|salary|wages|paycheck|pay ?check|direct dep|dir dep|adp|paychex|gusto|workday|trinet|rippling|justworks|paylocity|paycom)\b/i;
const PLATFORM = /\b(stripe|square|upwork|fiverr|etsy|shopify|uber|lyft|doordash|instacart|airbnb|patreon|substack)\b/i;
const YIELD = /\b(interest|dividend|dividends|int paid|apy)\b/i;

/**
 * What kind of income a deposit looks like from its bank description alone, or null when the
 * description gives nothing to go on. A guess: payroll services also pay contractors.
 */
export function guessIncomeKind(description: string): { kind: "w2" | "1099" | "other"; why: string } | null {
  if (PAYROLL.test(description)) return { kind: "w2", why: "the description reads like payroll" };
  if (PLATFORM.test(description)) return { kind: "1099", why: "it comes through a platform that pays contractors and sellers" };
  if (YIELD.test(description)) return { kind: "other", why: "it reads like interest or dividends" };
  return null;
}

/** Finds the entered source a payer belongs to: the one it was told, or the one whose name is all in the payer's description. */
export function sourceMatcher(db: Db) {
  const sources = db.prepare("SELECT id, name, kind, owner FROM income_sources ORDER BY name").all() as unknown as Source[];
  const told = new Map((db.prepare("SELECT payer, source_id FROM payer_sources").all() as { payer: string; source_id: number | null }[]).map((r) => [r.payer, r.source_id]));
  const words = sources.map((s) => ({ source: s, words: merchantKey(s.name).split(" ").filter(Boolean) })).sort((a, b) => b.words.length - a.words.length);
  const match = (payer: string): (Source & { basis: "auto" | "set" }) | null => {
    if (told.has(payer)) {
      const source = sources.find((s) => s.id === told.get(payer));
      return source ? { ...source, basis: "set" } : null;
    }
    const has = new Set(payer.split(" "));
    const found = words.find((w) => w.words.length > 0 && w.words.every((word) => has.has(word)));
    return found ? { ...found.source, basis: "auto" } : null;
  };
  return { sources, match, told: (payer: string) => told.has(payer) };
}

/**
 * What entered pay already accounts for in a tax year: the deposits that have a pay stub, and
 * the source-months where cash pay was entered without naming a deposit. A vest is pay too, but
 * no deposit comes of it, so it covers nothing.
 */
function coverage(db: Db, taxYear: number) {
  const events = db
    .prepare("SELECT id, source_id, paid_on, gross_cents, net_cents, transaction_id FROM income_events WHERE type <> 'rsu_vest' AND (transaction_id IS NOT NULL OR paid_on BETWEEN ? AND ?)")
    .all(`${taxYear}-01-01`, `${taxYear}-12-31`) as { id: number; source_id: number; paid_on: string; gross_cents: number; net_cents: number | null; transaction_id: number | null }[];
  return {
    stubs: new Map(events.filter((e) => e.transaction_id !== null).map((e) => [e.transaction_id!, e])),
    months: new Set(events.filter((e) => e.transaction_id === null).map((e) => `${e.source_id}|${e.paid_on.slice(0, 7)}`)),
  };
}

/**
 * What one pay stub says went into accounts (401(k), HSA, vested shares), each with the account
 * it is pointed at and two things worth knowing before adding it to that account's balance:
 * whether the account has a balance newer than the paycheck (which would already include the
 * money), and whether the account's own transactions already show a deposit of that amount.
 */
function stubContributions(db: Db, eventId: number) {
  const rows = db
    .prepare(
      `SELECT c.id, c.kind, c.amount_cents, c.employer_cents, c.state, c.account_id, a.name AS account, e.paid_on,
              (SELECT MAX(as_of) FROM balance_snapshots b WHERE b.account_id = c.account_id) AS balance_as_of
       FROM stub_contributions c JOIN income_events e ON e.id = c.event_id LEFT JOIN accounts a ON a.id = c.account_id
       WHERE c.event_id = ? ORDER BY c.kind`,
    )
    .all(eventId) as { id: number; kind: string; amount_cents: number; employer_cents: number; state: string; account_id: number | null; account: string | null; paid_on: string; balance_as_of: string | null }[];
  return rows.map(({ paid_on, balance_as_of, ...c }) => {
    const seen = c.account_id === null ? undefined : (db
      .prepare(
        `SELECT posted_on, amount_cents FROM transactions
         WHERE account_id = ? AND amount_cents IN (?, ?, ?) AND amount_cents > 0 AND posted_on BETWEEN date(?, '-3 days') AND date(?, '+10 days')
         ORDER BY posted_on LIMIT 1`,
      )
      .get(c.account_id, c.amount_cents, c.amount_cents - c.employer_cents, c.employer_cents, paid_on, paid_on) as { posted_on: string; amount_cents: number } | undefined);
    return { ...c, newer_balance: balance_as_of !== null && balance_as_of > paid_on ? balance_as_of : null, seen: seen ?? null };
  });
}

/** How far a deposit may land from a stub's pay date and still be taken for that paycheck. */
const DEPOSIT_WINDOW = { before: 3, after: 10 };
const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

/**
 * Every W-2 stream with its paychecks in a tax year, and where each one's pay stub stands.
 *
 * A deposit is "on_file" (and what the stub said), "wanted", "skipped" (said to have none), or
 * "entered" when pay for that stream and month was entered without naming a deposit: a stub
 * saved before the paycheck reached the bank records, or pay typed in from the command line.
 * An "entered" deposit is not counted as income on top of that pay, and `covered_by` says
 * which entry is the reason.
 *
 * `untied` lists the stubs that have no deposit yet. When a deposit turns up for the same
 * stream, for the stub's take-home amount and near its pay date, each points at the other
 * (`match` on the deposit, `deposit` on the stub) so the two can be tied with one answer.
 * Nothing is tied here.
 */
export function payStubs(db: Db, taxYear: number, owner?: string) {
  const { sources, match } = sourceMatcher(db);
  const { stubs, months } = coverage(db, taxYear);
  const skipped = new Set((db.prepare("SELECT transaction_id FROM stub_skips").all() as { transaction_id: number }[]).map((r) => r.transaction_id));
  type Deposit = {
    transaction_id: number; posted_on: string; amount_cents: number; description: string; status: "on_file" | "wanted" | "skipped" | "entered";
    stub: { id: number; gross_cents: number; net_cents: number | null } | null; contributions: ReturnType<typeof stubContributions>;
    covered_by: { id: number; paid_on: string }[]; match: { id: number; paid_on: string } | null;
  };
  type Untied = {
    id: number; paid_on: string; type: string; gross_cents: number; net_cents: number | null; contributions: ReturnType<typeof stubContributions>;
    deposit: { transaction_id: number; posted_on: string } | null;
  };
  const streams = new Map<number, { source: { id: number; name: string; owner: string }; accounts: Record<string, number>; deposits: Deposit[]; untied: Untied[] }>();
  const remembered = db.prepare("SELECT source_id, kind, account_id FROM source_accounts").all() as { source_id: number; kind: string; account_id: number }[];
  const streamOf = (source: { id: number; name: string; owner: string }) => {
    const stream = streams.get(source.id) ?? {
      source: { id: source.id, name: source.name, owner: source.owner },
      // The account each kind of contribution from this stream went to last time.
      accounts: Object.fromEntries(remembered.filter((r) => r.source_id === source.id).map((r) => [r.kind, r.account_id])),
      deposits: [], untied: [],
    };
    streams.set(source.id, stream);
    return stream;
  };
  // A stream is listed before it has a single deposit, so that a stub can be added to it.
  for (const s of sources) if (s.kind === "w2" && (!owner || s.owner.toLowerCase() === owner.toLowerCase())) streamOf(s);

  const waiting = db
    .prepare("SELECT id, source_id, paid_on, type, gross_cents, net_cents FROM income_events WHERE transaction_id IS NULL AND type <> 'rsu_vest' ORDER BY paid_on, id")
    .all() as { id: number; source_id: number; paid_on: string; type: string; gross_cents: number; net_cents: number | null }[];
  for (const e of waiting) {
    const stream = streams.get(e.source_id);
    if (stream && e.paid_on.slice(0, 4) === String(taxYear)) stream.untied.push({ id: e.id, paid_on: e.paid_on, type: e.type, gross_cents: e.gross_cents, net_cents: e.net_cents, contributions: stubContributions(db, e.id), deposit: null });
  }

  for (const d of depositsByPayer(db, `${taxYear}-01-01`, `${taxYear}-12-31`, owner)) {
    const source = d.counts ? match(d.payer) : null;
    if (!source || source.kind !== "w2") continue;
    const stream = streamOf(source);
    for (const t of d.transactions) {
      const stub = stubs.get(t.id);
      const status = stub ? "on_file" : months.has(`${source.id}|${d.month}`) ? "entered" : skipped.has(t.id) ? "skipped" : "wanted";
      stream.deposits.push({
        transaction_id: t.id, posted_on: t.posted_on, amount_cents: t.amount_cents, description: t.description, status,
        stub: stub ? { id: stub.id, gross_cents: stub.gross_cents, net_cents: stub.net_cents } : null,
        contributions: stub ? stubContributions(db, stub.id) : [],
        covered_by: status === "entered" ? waiting.filter((e) => e.source_id === source.id && e.paid_on.slice(0, 7) === d.month).map((e) => ({ id: e.id, paid_on: e.paid_on })) : [],
        match: null,
      });
    }
  }

  // Pair each waiting stub with the deposit it most likely describes: the same take-home amount,
  // close to the pay date, each deposit offered to one stub only. A stub dated last year can
  // still meet a deposit that landed in this one.
  for (const stream of streams.values()) {
    const open = stream.deposits.filter((x) => x.status !== "on_file");
    for (const e of waiting.filter((w) => w.source_id === stream.source.id && w.net_cents !== null)) {
      const near = open
        .filter((x) => !x.match && x.amount_cents === e.net_cents)
        .map((x) => ({ x, days: dayNumber(x.posted_on) - dayNumber(e.paid_on) }))
        .filter(({ days }) => days >= -DEPOSIT_WINDOW.before && days <= DEPOSIT_WINDOW.after)
        .sort((p, q) => Math.abs(p.days) - Math.abs(q.days))[0];
      if (!near) continue;
      near.x.match = { id: e.id, paid_on: e.paid_on };
      const listed = stream.untied.find((u) => u.id === e.id);
      if (listed) listed.deposit = { transaction_id: near.x.transaction_id, posted_on: near.x.posted_on };
    }
  }

  const list = [...streams.values()].map((s) => ({
    ...s,
    deposits: s.deposits.sort((a, b) => b.posted_on.localeCompare(a.posted_on) || b.transaction_id - a.transaction_id),
    untied: s.untied.sort((a, b) => b.paid_on.localeCompare(a.paid_on) || b.id - a.id),
    wanted: s.deposits.filter((x) => x.status === "wanted").length,
  }));
  const pending = (cs: ReturnType<typeof stubContributions>) => cs.filter((c) => c.state === "suggested" && !c.newer_balance && !c.seen).length;
  const suggested = list.reduce((n, s) => n + s.deposits.reduce((m, x) => m + pending(x.contributions), 0) + s.untied.reduce((m, u) => m + pending(u.contributions), 0), 0);
  return {
    wanted: list.reduce((n, s) => n + s.wanted, 0), suggested,
    /** Stubs with a deposit that looks like theirs, waiting to be tied to it. */
    to_tie: list.reduce((n, s) => n + s.untied.filter((u) => u.deposit).length, 0),
    streams: list.sort((a, b) => b.wanted - a.wanted || a.source.name.localeCompare(b.source.name)),
  };
}

/**
 * The part of a tax year's income known only from bank deposits: by payer, with the months it
 * covers, and what it comes to for the year and for `month`. `covered` lists the payers whose
 * deposits are all accounted for by entered pay, so nothing was added for them.
 */
export function bankIncome(db: Db, taxYear: number, month: string | null, owner?: string) {
  const { match } = sourceMatcher(db);
  const overrides = new Map((db.prepare("SELECT payer, kind FROM income_overrides").all() as { payer: string; kind: IncomeKind }[]).map((r) => [r.payer, r.kind]));
  const { stubs, months: entered } = coverage(db, taxYear);

  interface Payer {
    payer: string; name: string; amount_cents: number; month_cents: number; deposited_cents: number; months: string[];
    source: { id: number; name: string; basis: "auto" | "set" } | null; owner: string; kind: IncomeKind | null;
    /** W-2, 1099, business or other: the stream's, or a guess from the description, or not known. */
    income_kind: string | null; income_kind_basis: "set" | "guessed" | null; income_kind_why: string | null;
  }
  const payers = new Map<string, Payer>();
  for (const d of depositsByPayer(db, `${taxYear}-01-01`, `${taxYear}-12-31`, owner)) {
    if (!d.counts) continue;
    const source = match(d.payer);
    const p = payers.get(d.payer) ?? {
      payer: d.payer, name: d.name, amount_cents: 0, month_cents: 0, deposited_cents: 0, months: [],
      source: source && { id: source.id, name: source.name, basis: source.basis },
      // Income belongs to whoever the source says earned it; failing that, to whoever owns the account it lands in.
      owner: source?.owner ?? (d.owners.size === 1 ? [...d.owners][0]! : "joint"),
      // Only what has been said outright; the month's own view works out the rest.
      kind: overrides.get(d.payer) ?? null,
      income_kind: null, income_kind_basis: null, income_kind_why: null,
    };
    const guess = source ? null : guessIncomeKind(d.name);
    Object.assign(p, source ? { income_kind: source.kind, income_kind_basis: "set", income_kind_why: null } : guess ? { income_kind: guess.kind, income_kind_basis: "guessed", income_kind_why: guess.why } : {});
    p.name = d.name;
    p.deposited_cents += d.amount_cents;
    const wholeMonth = source !== null && entered.has(`${source.id}|${d.month}`);
    const open = wholeMonth ? 0 : d.transactions.filter((t) => !stubs.has(t.id)).reduce((n, t) => n + t.amount_cents, 0);
    if (open > 0) {
      p.amount_cents += open;
      p.months.push(d.month);
      if (d.month === month) p.month_cents += open;
    }
    payers.set(d.payer, p);
  }
  const all = [...payers.values()].sort((a, b) => b.amount_cents - a.amount_cents);
  const counted = all.filter((p) => p.amount_cents > 0);
  const byOwner = new Map<string, number>();
  for (const p of counted) byOwner.set(p.owner, (byOwner.get(p.owner) ?? 0) + p.amount_cents);
  const byKind = new Map<string, number>();
  for (const p of counted) byKind.set(p.income_kind ?? "unknown", (byKind.get(p.income_kind ?? "unknown") ?? 0) + p.amount_cents);
  // Everything each stream's payers deposited, counted or not: the take-home side to set against what was entered.
  const bySource = new Map<string, number>();
  for (const p of all) if (p.source) bySource.set(p.source.name, (bySource.get(p.source.name) ?? 0) + p.deposited_cents);
  return {
    year_cents: counted.reduce((n, p) => n + p.amount_cents, 0),
    month_cents: counted.reduce((n, p) => n + p.month_cents, 0),
    payers: counted,
    covered: all.filter((p) => p.amount_cents === 0).map((p) => ({ payer: p.payer, name: p.name, deposited_cents: p.deposited_cents, source: p.source!.name })),
    by_owner: [...byOwner].map(([owner, amount_cents]) => ({ owner, amount_cents })),
    by_kind: [...byKind].map(([kind, amount_cents]) => ({ kind, amount_cents })),
    deposited_by_source: [...bySource].map(([source, deposited_cents]) => ({ source, deposited_cents })),
  };
}

/** Gross income entered by hand for one month. */
export function enteredIncome(db: Db, month: string, owner?: string): number {
  return (db
    .prepare("SELECT COALESCE(SUM(e.gross_cents), 0) AS n FROM income_events e JOIN income_sources s ON s.id = e.source_id WHERE e.paid_on BETWEEN ? AND ? AND (? IS NULL OR s.owner = ? COLLATE NOCASE)")
    .get(`${month}-01`, `${month}-31`, owner ?? null, owner ?? null) as { n: number }).n;
}
